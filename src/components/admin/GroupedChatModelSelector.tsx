import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DefaultModel, AiAuthMethod } from '@/hooks/ai-config/types';
import type { ChatListGroup, ChatListPolicy } from '@/features/ai-providers/infrastructure/chatListGateway';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { LucideIcon } from 'lucide-react';
import { PROVIDER_STATUS_DOT, providerAvailability, type ProviderReason } from './shared/providerAvailability';

const identity = (provider_code: string, auth_method?: AiAuthMethod) => JSON.stringify([provider_code, auth_method ?? 'api_key']);
const groupName = (auth_method: AiAuthMethod) => auth_method === 'oauth' ? 'Auth' : 'API';
type TierSave = (providerCode: string, modelId: string, authMethod?: AiAuthMethod) => void;

/**
 * The copy for every reason the backend can attach to a provider or a model.
 *
 * The reasons used to be printed as a list under the dropdown, one line per
 * unusable provider. They now live inside the option they belong to, so the
 * admin reads them where the choice is made. English is the call-site default;
 * the Arabic bundle carries the translation.
 */
function useReasonText() {
  const { t } = useTranslation(['adminai']);
  return (reason: ProviderReason, providerCode?: string): string => {
    switch (reason) {
      case 'search_transport_unsupported':
        return t('adminai:reasonSearchTransportUnsupported', 'Search transport not supported');
      case 'oauth_tools_disabled':
        return providerCode === 'openai'
          ? t('adminai:reasonCodexToolsDisabled', 'OpenAI Codex subscription tools disabled.')
          : t('adminai:reasonClaudeToolsDisabled', 'Claude subscription tools disabled.');
      case 'oauth_tools_unsupported':
        return t('adminai:reasonOauthToolsUnsupported', 'Subscription tool transport unavailable for this provider.');
      case 'no_compatible_agent_models':
        return t('adminai:reasonNoCompatibleAgentModels', 'No verified tool-capable Agent models. Sync or configure tool capability in AI Providers.');
      case 'tools_unsupported':
        return t('adminai:reasonToolsUnsupported', 'Model has no verified tool capability.');
      case 'flag_off':
        return t('adminai:reasonFlagOff', 'Subscription calls disabled.');
      case 'inactive':
        return t('adminai:reasonProviderInactive', 'Provider inactive.');
      case 'not_connected':
        return t('adminai:reasonNotConnected', 'Connect a subscription in AI Providers.');
      case 'reauth_required':
        return t('adminai:reasonReauthRequired', 'Reauthentication required.');
      case 'disconnected':
        return t('adminai:reasonDisconnected', 'Subscription disconnected.');
      case 'api_key_absent':
        return t('adminai:reasonApiKeyAbsent', 'API key required.');
      case 'no_compatible_models':
        return t('adminai:reasonNoCompatibleModels', 'No compatible Chat models. Sync the catalogue in AI Providers.');
      case 'no_compatible_category_models':
        return t('adminai:reasonNoCompatibleCategoryModels', 'No compatible models. Sync the catalogue in AI Providers.');
      case 'no_compatible_triage_models':
        return t('adminai:reasonNoCompatibleTriageModels', 'No compatible Triage models. Sync the catalogue in AI Providers.');
      case 'unsupported_model':
        return t('adminai:reasonUnsupportedModel', 'Model not supported by subscription transport.');
      case 'oauth_max_tokens_unsupported':
        return t('adminai:reasonOauthMaxTokensUnsupported', 'Triage requires max_tokens: 200; OpenAI Codex Auth cannot honor this output cap.');
      case 'triage_api_unsupported':
        return t('adminai:reasonTriageApiUnsupported', 'Claude API transport is not supported for triage. Choose Claude Auth or a compatible API model.');
    }
  };
}

export function GroupedChatTier({ label, groups, current, onSelect, onDraftChange, isSaving, fallbackReason = 'no_compatible_models' }: {
  label: string; groups: ChatListGroup[]; current: DefaultModel | null; onSelect: TierSave; onDraftChange?: () => void; isSaving?: boolean;
  /** The reason shown when a group carries none but none of its models is selectable. */
  fallbackReason?: ProviderReason;
}) {
  const { t } = useTranslation(['adminai']);
  const reasonText = useReasonText();
  const savedIdentity = current ? identity(current.provider_code, current.auth_method) : '';
  const [draftGroup, setDraftGroup] = useState(savedIdentity);
  const [choosingModel, setChoosingModel] = useState(false);
  // Clearing a form's model draft keeps the newly chosen provider/group.
  useEffect(() => { if (savedIdentity) setDraftGroup(savedIdentity); setChoosingModel(false); }, [savedIdentity, current?.model_id]);
  const selected = groups.find(g => identity(g.provider_code, g.auth_method) === draftGroup);
  const savedGroup = groups.find(g => identity(g.provider_code, g.auth_method) === savedIdentity);
  const savedModel = savedGroup?.models.find(m => m.model_id === current?.model_id);
  const savedReason = savedGroup?.reason ?? savedModel?.reason;
  const modelValue = !choosingModel && savedIdentity === draftGroup ? current?.model_id ?? '' : '';
  const chooseModel = (modelId: string) => {
    const eligible = selected?.models.find(m => m.model_id === modelId);
    if (isSaving || !selected || selected.reason || !eligible || eligible.reason) return;
    setChoosingModel(false);
    onSelect(selected.provider_code, modelId, selected.auth_method === 'oauth' ? 'oauth' : undefined);
  };

  return <fieldset className="space-y-2 rounded-md border p-3">
    <legend className="px-1 text-sm font-medium">{label}</legend>
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="space-y-1 text-xs">{t('adminai:providerAuthentication', 'Provider / authentication')}
        <select aria-label={`${label} provider`} className="h-9 w-full rounded-md border bg-background px-2"
          value={draftGroup} disabled={isSaving} onChange={event => { setDraftGroup(event.target.value); setChoosingModel(true); onDraftChange?.(); }}>
          <option value="">{t('adminai:providerChoose', 'Choose provider...')}</option>
          {(['api_key', 'oauth'] as const).map(method => <optgroup key={method} label={groupName(method)}>
            {groups.filter(g => g.auth_method === method).map(g => {
              const status = providerAvailability(g, fallbackReason);
              const unusable = status.availability === 'unusable';
              const reason = status.reason ? reasonText(status.reason, g.provider_code) : null;
              // The dot and the name stay visible in the closed dropdown, and a
              // disabled option carries its reason in the text as well: the
              // admin reads why the option is closed without hovering it. The
              // reason travels with the option's tooltip and its accessible
              // name too, so a red option explains itself.
              const base = `${PROVIDER_STATUS_DOT[status.availability]} ${groupName(method)} · ${g.name} (${g.provider_code})`;
              const visible = reason ? `${base} — ${reason}` : base;
              const accessible = reason
                ? `${base} — ${t('adminai:providerStatusUnavailable', 'unavailable')}: ${reason}`
                : `${base} — ${t('adminai:providerStatusUsable', 'usable')}`;
              return <option key={identity(g.provider_code, method)} value={identity(g.provider_code, method)}
                disabled={unusable} data-status={unusable ? 'red' : 'green'}
                title={reason ?? undefined} aria-label={accessible}>
                {visible}
              </option>;
            })}
          </optgroup>)}
        </select>
      </label>
      <label className="space-y-1 text-xs">{selected ? groupName(selected.auth_method) : 'Group'} model
        <select aria-label={`${label} model`} className="h-9 w-full rounded-md border bg-background px-2"
          value={modelValue} disabled={isSaving || !selected || Boolean(selected.reason)} onChange={event => chooseModel(event.target.value)}>
          <option value="">Choose model...</option>
          {modelValue && !selected?.models.some(m => m.model_id === modelValue) && <option value={modelValue} disabled>{modelValue} — unavailable</option>}
          {selected?.models.map(m => <option key={JSON.stringify([selected.provider_code, selected.auth_method, m.model_id])} value={m.model_id} disabled={Boolean(m.reason)}>
            {groupName(selected.auth_method)} · {m.name}{m.provisional ? ' — Provisional registry entry' : ''}{m.reason ? ` — ${reasonText(m.reason, selected.provider_code)}` : ''}
          </option>)}
        </select>
      </label>
    </div>
    {current && <p className="text-xs font-medium">{groupName(current.auth_method ?? 'api_key')} · {current.provider_code} · {current.model_id}</p>}
    {current && <p className="text-xs text-muted-foreground">{savedReason ? reasonText(savedReason, current.provider_code) : !savedModel ? 'Saved model unavailable.' : savedModel.provisional ? 'Provisional registry entry; catalogue sync pending.' : ''}</p>}
    {selected?.synced_at && <p className="text-xs text-muted-foreground">Catalogue synced: {selected.synced_at}</p>}
    <a className="text-xs underline" href="/admin/settings?tab=ai&sub=Providers">{t('adminai:manageConnections', 'Manage connections and catalogue sync in AI Providers')}</a>
  </fieldset>;
}

export function GroupedChatModelSelector({ title, description, icon: Icon, policy, currentDefault, currentFallback, currentFallback2,
  onSetDefault, onSetFallback, onSetFallback2, isSaving, saveError, readOnly, children, category }: {
  title: string; description: string; icon: LucideIcon; policy: Extract<ChatListPolicy, { enabled?: true }>;
  currentDefault: DefaultModel | null; currentFallback: DefaultModel | null; currentFallback2: DefaultModel | null;
  onSetDefault: TierSave; onSetFallback: TierSave; onSetFallback2: TierSave; isSaving?: boolean; saveError?: string; readOnly?: boolean; children?: ReactNode; category?: string;
}) {
  // The reason a group shows when it carries none but none of its models is
  // selectable: it names the category the admin has to sync.
  const fallbackReason: ProviderReason =
    category === 'agent' ? 'no_compatible_agent_models'
      : category === 'agent_triage' ? 'no_compatible_triage_models'
        // The Search category is not the Chat one: its fallback reason names
        // no category at all.
        : category === 'search' ? 'no_compatible_category_models'
          : 'no_compatible_models';
  return <Card><CardHeader><CardTitle className="flex items-center gap-2 text-base"><Icon className="h-5 w-5" />{title}</CardTitle><CardDescription>{description}</CardDescription></CardHeader>
    <CardContent className="space-y-3">
      {saveError && <p role="alert" className="text-sm text-destructive">{saveError} Choose the model again to retry.</p>}
      {isSaving && <p role="status">Saving...</p>}
      <GroupedChatTier label="Primary" groups={policy.groups} current={currentDefault} onSelect={onSetDefault} isSaving={isSaving || readOnly} fallbackReason={fallbackReason} />
      <GroupedChatTier label="Fallback" groups={policy.groups} current={currentFallback} onSelect={onSetFallback} isSaving={isSaving || readOnly || !currentDefault} fallbackReason={fallbackReason} />
      <GroupedChatTier label="Fallback 2" groups={policy.groups} current={currentFallback2} onSelect={onSetFallback2} isSaving={isSaving || readOnly || !currentDefault || !currentFallback} fallbackReason={fallbackReason} />
      {children}
      {category === 'agent' ? <p className="text-xs text-muted-foreground">Every Auth tier requires a later active tool-capable API fallback. Configure API recovery first. Unsafe mutating tools block Auth; tools are never silently removed. No hardcoded fallback.</p> : category === 'agent_triage'
        ? <p className="text-xs text-muted-foreground">Claude Auth uses prompt-requested JSON, validated by the strict parser; provider-enforced JSON mode is unavailable. Triage never executes tools. Uncertain or unavailable triage preserves normal Agent behavior. No hardcoded fallback.</p>
        : category === 'search' ? <p className="text-xs text-muted-foreground">Auth: Search transport not supported. Choose a search-capable API model.</p>
        : <p className="text-xs text-muted-foreground">Last Resort (Hardcoded): google/gemini-3-flash-preview. Capped requests require a compatible tier. Claude Auth supports caps; OpenAI Codex Auth skips to a configured compatible tier.</p>}
    </CardContent>
  </Card>;
}
