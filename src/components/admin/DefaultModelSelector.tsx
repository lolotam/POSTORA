import { useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@/components/ui/card';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { Check, ChevronsUpDown, Loader2, Shield, ShieldAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { AIProvider, AIModel, AiAuthMethod, DefaultModel, ModelCategory } from '@/hooks/useAIConfiguration';
import { useAiProviderAuthCapabilities } from '@/hooks/ai-config/useAiProviderAuth';
import { useOpenRouterModels, extractSeries, formatPrice } from '@/hooks/useOpenRouterModels';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { ModelParamControls } from '@/components/admin/shared/ModelParamControls';
import { defaultParamsFor, mergeModelSpec } from '@/lib/higgsfieldModelSpecs';
import { SearchableModelPicker, LARGE_PROVIDER_THRESHOLD } from '@/components/admin/SearchableModelPicker';
import { GroupedChatModelSelector } from './GroupedChatModelSelector';
import { PROVIDER_STATUS_DOT } from './shared/providerAvailability';
import type { ChatListPolicy } from '@/features/ai-providers/infrastructure/chatListGateway';

function primarySpecFor(row: AIModel | null, capability: string) {
  return mergeModelSpec(row?.model_id ?? '', row?.metadata ?? null, capability === 'video' ? 'video' : 'image');
}

const CATEGORY_MODALITY: Record<string, string> = {
  chat: 'text', search: 'text', image: 'image', tts: 'audio', video: 'video', agent: 'text', vision: 'text',
};

// What a category's model must ACCEPT, on top of what it produces. Image & Document
// Understanding sends the image itself, so a text-only model is not a valid rung: the
// backend would hand it an image_url and the rung would fail on every message.
const CATEGORY_INPUT_MODALITY: Record<string, string> = {
  vision: 'image',
};

// Capabilities a category also accepts. Triage slots take decision models (`triage`, Jev)
// and fast chat models an admin approved for triage (`triage_chat`), which the agent asks
// for the same answers as JSON. A separate tag, because the catalogue sync manages
// `triage` on OpenRouter and would strip it from a chat model.
const CAPABILITY_ALSO: Record<string, string[]> = {
  triage: ['triage_chat'],
};

export function servesCapability(capabilities: string[] | null | undefined, capability: string): boolean {
  if (!capabilities) return false;
  return capabilities.includes(capability) || (CAPABILITY_ALSO[capability] ?? []).some((c) => capabilities.includes(c));
}

/** The live OpenRouter catalogue narrowed to models that can serve this category. */
export function openRouterModelsFor<T extends { name: string; architecture: { output_modalities?: string[]; input_modalities?: string[] } }>(
  catalogue: T[],
  category: string,
): T[] {
  const output = CATEGORY_MODALITY[category] || 'text';
  const input = CATEGORY_INPUT_MODALITY[category];
  return catalogue
    .filter(m => m.architecture.output_modalities?.includes(output))
    .filter(m => !input || m.architecture.input_modalities?.includes(input))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const CATEGORY_LAST_RESORT: Record<string, { provider: string; model: string } | null> = {
  chat: { provider: 'google', model: 'gemini-3-flash-preview' },
  image: { provider: 'google', model: 'gemini-2.5-flash-image' },
  tts: { provider: 'google', model: 'gemini-3.8-flash-tts' },
  video: null,
  search: null,
  stt: null,
  // Mirrors CATEGORY_LAST_RESORT.vision in supabase/functions/_shared/ai-fallback.ts.
  vision: { provider: 'openrouter', model: 'google/gemini-3.1-flash-lite' },
  // No last resort. ai-agent-reply's hardcoded gpt-4o-mini default is removed in
  // the same change; an unconfigured chain escalates to a human instead of
  // silently calling a model no admin chose.
  agent: null,
};

/**
 * The categories a subscription tier may serve.
 *
 * Tool calling is out of scope for OAuth tiers (spec §4): the agent category
 * carries tools, so a subscription tier there would be skipped at request
 * time. `agent_triage` carries no tools and does qualify.
 */
const OAUTH_CATEGORIES = ['chat', 'agent_triage'] as const;

function isOAuthCategory(category: string): boolean {
  return (OAUTH_CATEGORIES as readonly string[]).includes(category);
}

interface DefaultModelSelectorProps {
  textListPolicy?: ChatListPolicy;
  saveError?: string;
  category: ModelCategory;
  capability: string;
  title: string;
  description: string;
  icon: LucideIcon;
  providers: AIProvider[];
  models: AIModel[];
  currentDefault: DefaultModel | null;
  currentFallback: DefaultModel | null;
  currentFallback2: DefaultModel | null;
  onSetDefault: (providerCode: string, modelId: string, authMethod?: AiAuthMethod) => void;
  onSetFallback: (providerCode: string, modelId: string, authMethod?: AiAuthMethod) => void;
  onSetFallback2: (providerCode: string, modelId: string, authMethod?: AiAuthMethod) => void;
  /**
   * Persist the primary model's knobs. Omit to hide the parameter controls
   * entirely -- a category whose engine does not read ai_models.admin_params
   * must not show a Save button that discards what the admin typed.
   */
  onSetAdminParams?: (modelRowId: string, params: Record<string, string | number | boolean>) => void;
  /**
   * Per-model disable reason, or null when the model is selectable. Categories
   * with storage constraints (embedding vector widths) use this to keep
   * unusable models visible but never silently selectable.
   */
  modelNote?: (model: AIModel) => string | null;
  isSaving?: boolean;
}

export function DefaultModelSelector(props: DefaultModelSelectorProps) {
  if (props.category === 'search' && props.textListPolicy?.enabled && props.textListPolicy.searchGroups) {
    return <GroupedChatModelSelector {...props} policy={{ ...props.textListPolicy, groups: props.textListPolicy.searchGroups }} />;
  }
  if (props.category === 'agent' && props.textListPolicy?.enabled && props.textListPolicy.agentGroups) {
    return <GroupedChatModelSelector {...props} policy={{ ...props.textListPolicy, groups: props.textListPolicy.agentGroups }} />;
  }
  if (props.category === 'agent_triage' && props.textListPolicy?.enabled && props.textListPolicy.triageGroups) {
    return <GroupedChatModelSelector {...props} policy={{ ...props.textListPolicy, groups: props.textListPolicy.triageGroups }} />;
  }
  if (props.category === 'chat' && props.textListPolicy?.enabled) {
    return <GroupedChatModelSelector {...props} policy={props.textListPolicy} />;
  }
  return <LegacyDefaultModelSelector {...props} />;
}

function LegacyDefaultModelSelector({
  category, capability, title, description, icon: Icon,
  providers, models, currentDefault, currentFallback, currentFallback2,
  onSetDefault, onSetFallback, onSetFallback2, onSetAdminParams, modelNote, isSaving,
}: DefaultModelSelectorProps) {
  const primaryRow = useMemo(
    () =>
      currentDefault
        ? models.find(
            (m) =>
              m.model_id === currentDefault.model_id &&
              m.ai_providers?.provider_code === currentDefault.provider_code,
          ) ?? null
        : null,
    [models, currentDefault],
  );
  const savedParams = useMemo(
    () => ({ ...defaultParamsFor(primarySpecFor(primaryRow, capability)), ...(primaryRow?.admin_params ?? {}) }),
    [primaryRow, capability],
  );
  const [paramDraft, setParamDraft] = useState<Record<string, string | number | boolean>>(savedParams);
  // Re-seed when the administrator switches model: the previous model's knobs
  // are meaningless for the new one.
  useEffect(() => { setParamDraft(savedParams); }, [savedParams]);
  const paramsDirty = JSON.stringify(paramDraft) !== JSON.stringify(savedParams);

  const primarySpec = useMemo(
    () =>
      primarySpecFor(primaryRow, capability),
    [primaryRow, capability],
  );

  const filteredModels = useMemo(
    () => models.filter(m => m.is_active && servesCapability(m.capabilities, capability)),
    [models, capability]
  );

  const availableProviders = useMemo(() => {
    const providerIds = new Set(filteredModels.map(m => m.provider_id));
    return providers.filter(p => p.is_active && providerIds.has(p.id));
  }, [providers, filteredModels]);

  const oauthCategory = isOAuthCategory(category);
  const { data: authCapabilities } = useAiProviderAuthCapabilities({ enabled: oauthCategory });
  const hasOAuthModels = oauthCategory && authCapabilities?.enabled && authCapabilities.providers.some(
    p => p.active && (p.status === 'connected' || p.status === 'reauth_required') && p.models.length > 0,
  );
  const hasModels = filteredModels.length > 0 || hasOAuthModels;
  const lastResort = CATEGORY_LAST_RESORT[category];

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Icon className="w-5 h-5" />
          {title}
        </CardTitle>
        <CardDescription className="text-xs">{description}</CardDescription>
      </CardHeader>
      <CardContent>
        {!hasModels ? (
          <p className="text-sm text-muted-foreground italic">No models available for this category yet.</p>
        ) : (
          <div className="space-y-4">
            {/* Primary */}
            <TierSelector
              label="Primary"
              icon={<Check className="w-3.5 h-3.5 text-primary" />}
              providers={availableProviders}
              allProviders={providers}
              filteredModels={filteredModels}
              currentModel={currentDefault}
              onSelect={onSetDefault}
              isSaving={isSaving}
              category={category}
              modelNote={modelNote}
            />

            <Separator />

            {/* Fallback */}
            <TierSelector
              label="Fallback"
              icon={<Shield className="w-3.5 h-3.5 text-warning" />}
              providers={availableProviders}
              allProviders={providers}
              filteredModels={filteredModels}
              currentModel={currentFallback}
              onSelect={onSetFallback}
              isSaving={isSaving}
              category={category}
              modelNote={modelNote}
            />

            <Separator />

            {/* Fallback 2 */}
            <TierSelector
              label="Fallback 2"
              icon={<Shield className="w-3.5 h-3.5 text-muted-foreground" />}
              providers={availableProviders}
              allProviders={providers}
              filteredModels={filteredModels}
              currentModel={currentFallback2}
              onSelect={onSetFallback2}
              isSaving={isSaving}
              category={category}
              modelNote={modelNote}
            />

            {onSetAdminParams && primaryRow && primarySpec.parameters.length > 0 && (
              <>
                <Separator />
                <div className="space-y-2">
                  <p className="text-sm font-medium">{primaryRow.name} parameters</p>
                  <p className="text-xs text-muted-foreground">
                    Applied to every generation with this model. Aspect ratio stays with the user.
                  </p>
                  <ModelParamControls
                    spec={primarySpec}
                    values={paramDraft}
                    onChange={setParamDraft}
                    omit={['aspect_ratio']}
                    disabled={isSaving}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isSaving || !paramsDirty}
                    onClick={() => onSetAdminParams(primaryRow.id, paramDraft)}
                  >
                    {isSaving ? <Loader2 className="me-2 h-3.5 w-3.5 animate-spin" /> : null}
                    Save parameters
                  </Button>
                </div>
              </>
            )}

                        {/* Last Resort */}
            {lastResort && (
              <>
                <Separator />
                <div className="space-y-1">
                  <Label className="text-xs flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 text-destructive" />
                    Last Resort (Hardcoded)
                  </Label>
                  <Badge variant="outline" className="gap-1 text-xs">
                    {lastResort.provider}/{lastResort.model}
                  </Badge>
                </div>
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

interface TierSelectorProps {
  label: string;
  icon: React.ReactNode;
  providers: AIProvider[];
  allProviders: AIProvider[];
  filteredModels: AIModel[];
  currentModel: DefaultModel | null;
  onSelect: (providerCode: string, modelId: string, authMethod?: AiAuthMethod) => void;
  isSaving?: boolean;
  category: ModelCategory;
  modelNote?: (model: AIModel) => string | null;
}

function TierSelector({ label, icon, providers, allProviders, filteredModels, currentModel, onSelect, isSaving, category, modelNote }: TierSelectorProps) {
  const { t } = useTranslation(['adminai']);
  const oauthCategory = isOAuthCategory(category);
  // The reason a provider carries when it cannot serve this category. The copy
  // names no category, because the same reason is asked for in every one.
  const noModelsReason = t('adminai:reasonNoCompatibleCategoryModels', 'No compatible models. Sync the catalogue in AI Providers.');
  // The reason a provider the admin switched off carries: it is not waiting
  // for a catalogue, so it must not borrow the no-models reason.
  const inactiveReason = t('adminai:reasonProviderInactive', 'Provider inactive.');
  // The capabilities answer carries each provider's key status, which a
  // category that can be served by a subscription needs to tell an API-key
  // provider from a subscription-only one.
  const { data: caps } = useAiProviderAuthCapabilities({ enabled: oauthCategory });

  // A provider that was never connected has nothing to offer, so it is not
  // listed at all. One that needs a reconnect stays visible but disabled.
  // With the flag off, in a category that cannot be served by a
  // subscription, or for a provider the admin switched off, no Auth entry
  // exists, so a stored oauth tier shows as unset.
  const oauthProviders = useMemo(
    () => caps?.enabled && oauthCategory
      ? caps.providers.filter(p => p.active && (p.status === 'connected' || p.status === 'reauth_required'))
      : [],
    [caps, oauthCategory],
  );

  const showAuthGroup = oauthProviders.length > 0;

  // A provider that answers through a subscription belongs to the Auth group.
  // It stays in the API key group only when it carries an API key of its own,
  // so the admin cannot save a tier with no key behind it. A provider without
  // a subscription keeps its place: a user's own key can still answer for it.
  // Every provider is listed, so a provider without a usable model for this
  // category stays visible and carries a red dot instead of vanishing from the
  // dropdown. A provider the admin reaches only through a subscription keeps
  // its place: a user's own key can still answer for it.
  const apiKeyProviders = useMemo(() => {
    if (!oauthCategory || !caps?.enabled) return allProviders;
    const subscriptionOnly = new Set<string>(
      caps.providers
        .filter(p => p.has_api_key === false && (p.status === 'connected' || p.status === 'reauth_required'))
        .map(p => p.provider_code),
    );
    return allProviders.filter(p => !subscriptionOnly.has(p.provider_code));
  }, [allProviders, caps, oauthCategory]);

  // The providers that can actually serve this category: they carry a usable
  // model, so their dot is green and their option is selectable.
  const usableProviderIds = useMemo(() => new Set(providers.map(p => p.id)), [providers]);

  // An oauth tier must never read as an API-key tier of the same provider: it
  // would look valid while the subscription is gone, and Radix would swallow a
  // re-pick of the same model as "unchanged".
  const apiModelId = currentModel?.auth_method === 'oauth' ? '' : currentModel?.model_id || '';

  const initialSelection = useMemo(() => {
    if (!currentModel?.provider_code) return '';
    if (currentModel.auth_method === 'oauth') {
      const known = oauthProviders.some(p => p.provider_code === currentModel.provider_code);
      return known ? `oauth:${currentModel.provider_code}` : '';
    }
    const p = providers.find(p => p.provider_code === currentModel.provider_code);
    return p ? `api:${p.id}` : '';
  }, [currentModel, providers, oauthProviders]);

  const [selection, setSelection] = useState(initialSelection);

  useEffect(() => {
    // A stored tier wins. When it disappears, an Auth selection that pointed at
    // it is cleared so its model list does not linger; an API-key provider the
    // admin is still choosing a model for is kept.
    setSelection(prev => initialSelection || (prev.startsWith('oauth:') ? '' : prev));
  }, [initialSelection]);

  const selectedProviderId = selection.startsWith('api:') ? selection.slice('api:'.length) : '';
  const selectedOAuthCode = selection.startsWith('oauth:') ? selection.slice('oauth:'.length) : '';

  const selectedOAuthCapability = useMemo(
    () => oauthProviders.find(p => p.provider_code === selectedOAuthCode) ?? null,
    [oauthProviders, selectedOAuthCode],
  );
  const oauthModelIds = selectedOAuthCapability?.models ?? [];

  const providerModels = useMemo(
    () => filteredModels.filter(m => m.provider_id === selectedProviderId),
    [filteredModels, selectedProviderId]
  );

  const selectedProvider = allProviders.find(p => p.id === selectedProviderId);
  const isOpenRouter = selectedProvider?.provider_code === 'openrouter';

  const { data: openRouterModels, isLoading: orLoading } = useOpenRouterModels();
  const filteredORModels = useMemo(() => {
    if (!isOpenRouter || !openRouterModels) return [];
    return openRouterModelsFor(openRouterModels, category);
  }, [isOpenRouter, openRouterModels, category]);

  const [orOpen, setOrOpen] = useState(false);
  const [orSearch, setOrSearch] = useState('');

  const visibleORModels = useMemo(() => {
    if (!orSearch) return filteredORModels.slice(0, 100);
    const q = orSearch.toLowerCase();
    return filteredORModels.filter(m =>
      m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
    ).slice(0, 100);
  }, [filteredORModels, orSearch]);

  const handleModelChange = (modelId: string) => {
    // A subscription tier is saved with its auth method, so the backend knows
    // to serve it through the stored OAuth credential.
    if (selectedOAuthCode) {
      onSelect(selectedOAuthCode, modelId, 'oauth');
      return;
    }
    const provider = allProviders.find(p => p.id === selectedProviderId);
    if (provider) onSelect(provider.provider_code, modelId);
  };

  return (
    <div className="space-y-2">
      <Label className="text-xs flex items-center gap-1.5">
        {icon}
        {label}
      </Label>
      <div className="grid grid-cols-2 gap-2">
        <Select value={selection} onValueChange={setSelection}>
          <SelectTrigger className="w-full text-xs h-8">
            <SelectValue placeholder="Provider..." />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectLabel className="text-[10px]">API key</SelectLabel>
              {apiKeyProviders.map(p => {
                const usable = usableProviderIds.has(p.id);
                // A provider with no usable model for this category says so in
                // its own option: the reason is read where the choice is made,
                // and it travels with the option's name and its tooltip.
                const reason = usable ? null : p.is_active ? noModelsReason : inactiveReason;
                return (
                  <SelectItem key={p.id} value={`api:${p.id}`} disabled={!usable}
                    data-status={usable ? 'green' : 'red'}
                    title={reason ?? undefined}
                    aria-label={reason ? `${p.name} ${p.provider_code} — ${reason}` : undefined}>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span aria-hidden="true">{PROVIDER_STATUS_DOT[usable ? 'usable' : 'unusable']}</span>
                      <span className="text-xs">{p.name}</span>
                      <Badge variant="outline" className="text-[9px] py-0">{p.provider_code}</Badge>
                      {reason && <span className="text-[10px] text-muted-foreground">{reason}</span>}
                    </div>
                  </SelectItem>
                );
              })}
            </SelectGroup>
            {showAuthGroup && (
              <SelectGroup>
                <SelectLabel className="text-[10px]">Auth (subscription)</SelectLabel>
                {oauthProviders.map(o => {
                  // A connected subscription with no model yet is not usable:
                  // it carries a red dot and says why, exactly like a
                  // disconnected one does.
                  const usable = o.status === 'connected' && o.models.length > 0;
                  const reason = o.status === 'reauth_required'
                    ? t('adminai:reasonReauthRequired', 'Reauthentication required.')
                    : o.status !== 'connected'
                      ? t('adminai:reasonNotConnected', 'Connect a subscription in AI Providers.')
                      : usable ? null : noModelsReason;
                  const label = `${o.name ?? o.provider_code} — subscription ${o.status === 'connected' ? 'oauth' : 'reconnect'}`;
                  return (
                    <SelectItem
                      key={o.oauth_provider}
                      value={`oauth:${o.provider_code}`}
                      disabled={!usable}
                      data-status={usable ? 'green' : 'red'}
                      title={reason ?? undefined}
                      aria-label={reason ? `${label} — ${reason}` : undefined}
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span aria-hidden="true">{PROVIDER_STATUS_DOT[usable ? 'usable' : 'unusable']}</span>
                        <span className="text-xs">{o.name ?? o.provider_code} — subscription</span>
                        <Badge variant="outline" className="text-[9px] py-0">
                          {o.status === 'connected' ? 'oauth' : 'reconnect'}
                        </Badge>
                        {reason && <span className="text-[10px] text-muted-foreground">{reason}</span>}
                      </div>
                    </SelectItem>
                  );
                })}
              </SelectGroup>
            )}
          </SelectContent>
        </Select>

        {/* Triage models list from the synced ai_models rows, not the live OpenRouter catalogue below:
            openrouter-models never requests output_modalities=all, so Jev's "decisions" modality
            never reaches that picker and a chat model would show up in its place. */}
        {selectedOAuthCode ? (
          <Select
            value={currentModel?.auth_method === 'oauth' && currentModel?.provider_code === selectedOAuthCode ? currentModel?.model_id || '' : ''}
            onValueChange={handleModelChange} disabled={isSaving || selectedOAuthCapability?.status !== 'connected'}>
            <SelectTrigger className="w-full text-xs h-8">
              <SelectValue placeholder="Model..." />
            </SelectTrigger>
            <SelectContent>
              {oauthModelIds.map(id => (
                <SelectItem key={id} value={id}>
                  <span className="text-xs">{id}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : selectedProviderId && isOpenRouter && category !== 'agent_triage' ? (
          <Popover open={orOpen} onOpenChange={setOrOpen}>
            <PopoverTrigger asChild>
              <Button variant="outline" role="combobox" aria-expanded={orOpen}
                className="w-full justify-between font-normal text-xs h-8" disabled={isSaving || orLoading}>
                {orLoading ? (
                  <span className="flex items-center gap-1"><Loader2 className="w-3 h-3 animate-spin" />Loading...</span>
                ) : currentModel?.provider_code === 'openrouter' && apiModelId ? (
                  <span className="truncate text-xs">{apiModelId}</span>
                ) : 'Model...'}
                <ChevronsUpDown className="ms-1 h-3 w-3 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[400px] p-0" align="start">
              <Command shouldFilter={false}>
                <CommandInput placeholder="Search models..." value={orSearch} onValueChange={setOrSearch} />
                <CommandList className="max-h-[300px]">
                  <CommandEmpty>No models found.</CommandEmpty>
                  <CommandGroup>
                    {visibleORModels.map(m => (
                      <CommandItem key={m.id} value={m.id} onSelect={() => { handleModelChange(m.id); setOrOpen(false); setOrSearch(''); }}>
                        <div className="flex items-center gap-2 w-full min-w-0">
                          <Check className={`w-3 h-3 shrink-0 ${currentModel?.model_id === m.id ? 'opacity-100' : 'opacity-0'}`} />
                          <span className="truncate flex-1">{m.name}</span>
                          <Badge variant="outline" className="text-[10px] py-0 shrink-0">{extractSeries(m.id)}</Badge>
                          <span className="text-[10px] text-muted-foreground shrink-0">{formatPrice(m.pricing.prompt)}</span>
                        </div>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
        ) : selectedProviderId && providerModels.length > LARGE_PROVIDER_THRESHOLD ? (
          <SearchableModelPicker
            models={providerModels}
            value={currentModel?.provider_code === selectedProvider?.provider_code ? apiModelId : ''}
            onSelect={handleModelChange} disabled={isSaving} modelNote={modelNote} />
        ) : selectedProviderId ? (
          <Select
            value={currentModel?.provider_code === selectedProvider?.provider_code ? apiModelId : ''}
            onValueChange={handleModelChange} disabled={isSaving}>
            <SelectTrigger className="w-full text-xs h-8">
              <SelectValue placeholder="Model..." />
            </SelectTrigger>
            <SelectContent>
              {providerModels.map(m => {
                const note = modelNote ? modelNote(m) : null;
                return (
                  <SelectItem key={m.id} value={m.model_id} disabled={note !== null}>
                    <span className="text-xs">{m.name}</span>
                    {note && <span className="text-[10px] text-muted-foreground ms-1.5 truncate">{note}</span>}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        ) : (
          <div className="h-8" />
        )}
      </div>

      {currentModel?.model_id && (
        <Badge variant="outline" className="gap-1 text-[10px]">
          <Check className="w-2.5 h-2.5" />
          {currentModel.model_id}
        </Badge>
      )}
    </div>
  );
}
