import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import '@/i18n';
import { DefaultModelSelector } from './DefaultModelSelector';
import type { ChatListGroup, ChatListPolicy } from '@/features/ai-providers/infrastructure/chatListGateway';

vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke: vi.fn(async () => ({ data: { enabled: false, providers: [] }, error: null })) } } }));
vi.mock('@/hooks/useOpenRouterModels', () => ({ useOpenRouterModels: () => ({ data: [] }), extractSeries: () => '', formatPrice: () => '' }));

/**
 * The reasons now travel with the option they belong to, so they are read from
 * the option's accessible name instead of a list under the dropdown.
 */
const providerOptionNames = (label = 'Primary') =>
  within(screen.getByRole('combobox', { name: `${label} provider` }))
    .getAllByRole('option')
    .map(option => option.getAttribute('aria-label') ?? option.textContent ?? '');

const group = (auth_method: 'api_key' | 'oauth', reason: ChatListGroup['reason'] = null) => ({
  provider_code: 'claude', auth_method, name: auth_method === 'oauth' ? 'Claude subscription' : 'Claude', reason,
  synced_at: null, models: [{ model_id: 'same', name: 'Same', provisional: auth_method === 'oauth', reason: null }],
});

function renderPolicy(policy: ChatListPolicy, extra: Record<string, unknown> = {}) {
  const save = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}><DefaultModelSelector
    category="chat" capability="chat" title="Chat Models" description="" icon={Bot}
    providers={[]} models={[]} currentDefault={{ provider_code: 'claude', model_id: 'same', auth_method: 'oauth' }}
    currentFallback={null} currentFallback2={null} onSetDefault={save} onSetFallback={save} onSetFallback2={save}
    textListPolicy={policy} {...extra}
  /></QueryClientProvider>);
  return save;
}

describe('flagged Chat selector', () => {
  it('keeps Search API capability and disables Auth in every slot', () => {
    renderPolicy({ enabled: true, groups: [], searchGroups: [group('api_key'), group('oauth', 'search_transport_unsupported')] }, { category: 'search', capability: 'search' });
    expect(screen.getAllByRole('group', { name: 'API' })).toHaveLength(3);
    expect(screen.getAllByRole('group', { name: 'Auth' })).toHaveLength(3);
    const primary = screen.getByRole('combobox', { name: 'Primary provider' });
    expect(within(primary).getByRole('option', { name: /Auth · Claude subscription/ })).toBeDisabled();
    expect(providerOptionNames().some(name => name.includes('Search transport not supported'))).toBe(true);
    expect(screen.queryByText(/Last Resort \(Hardcoded\)/)).not.toBeInTheDocument();
  });
  it('shows Agent Auth groups and tool/fallback requirements for every slot', () => {
    renderPolicy({ enabled: true, groups: [], agentGroups: [group('api_key'), group('oauth'),
      { ...group('oauth', 'oauth_tools_unsupported'), provider_code: 'openai', name: 'OpenAI Codex subscription' }] }, { category: 'agent' });
    expect(screen.getAllByRole('group', { name: 'API' })).toHaveLength(3);
    expect(screen.getAllByRole('group', { name: 'Auth' })).toHaveLength(3);
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeEnabled();
    expect(screen.getByText(/Every Auth tier requires a later active tool-capable API fallback/)).toBeInTheDocument();
    expect(providerOptionNames().some(name => name.includes('Subscription tool transport unavailable'))).toBe(true);
    expect(screen.queryByText(/Last Resort \(Hardcoded\)/)).not.toBeInTheDocument();
  });
  it('keeps a saved Agent Auth choice disabled with its exact tool flag reason', () => {
    renderPolicy({ enabled: true, groups: [], agentGroups: [group('oauth', 'oauth_tools_disabled')] }, { category: 'agent' });
    expect(screen.getByText('Auth · claude · same')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeDisabled();
    expect(screen.getAllByText('Claude subscription tools disabled.').length).toBeGreaterThan(0);
  });
  it('keeps a saved Codex Agent Auth choice disabled with its own provider flag reason', () => {
    const codex = { ...group('oauth', 'oauth_tools_disabled'), provider_code: 'openai', name: 'OpenAI Codex subscription' };
    const save = renderPolicy({ enabled: true, groups: [], agentGroups: [codex] }, {
      category: 'agent', currentDefault: { provider_code: 'openai', model_id: 'same', auth_method: 'oauth' },
    });
    expect(screen.getByText('Auth · openai · same')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeDisabled();
    expect(screen.getAllByText('OpenAI Codex subscription tools disabled.').length).toBeGreaterThan(0);
    expect(screen.queryByText('Claude subscription tools disabled.')).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });
  it.each(['Primary', 'Fallback', 'Fallback 2'])('saves eligible Codex Agent Auth through the %s slot with distinct API/Auth identity', label => {
    const codex = { ...group('oauth'), provider_code: 'openai', name: 'OpenAI Codex subscription' };
    const api = { ...group('api_key'), provider_code: 'openai', name: 'OpenAI' };
    const save = renderPolicy({ enabled: true, groups: [], agentGroups: [api, group('oauth'), codex] }, {
      category: 'agent', currentFallback: { provider_code: 'openai', model_id: 'same' },
    });
    const provider = screen.getByRole('combobox', { name: `${label} provider` });
    expect(within(provider).getByRole('option', { name: /Auth · OpenAI Codex subscription/ })).toBeEnabled();
    fireEvent.change(provider, { target: { value: JSON.stringify(['openai', 'oauth']) } });
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: `${label} model` }), { target: { value: 'same' } });
    expect(save).toHaveBeenCalledExactlyOnceWith('openai', 'same', 'oauth');
  });
  it('uses Triage readiness in all slots, explains parsed JSON and the Codex 200-token refusal without claiming a hardcoded floor', () => {
    renderPolicy({ enabled: true, groups: [], triageGroups: [group('oauth'), { ...group('oauth', 'oauth_max_tokens_unsupported'), provider_code: 'openai', name: 'OpenAI Codex subscription' }] },
      { category: 'agent_triage', capability: 'triage' });
    expect(screen.getAllByRole('group', { name: 'API' })).toHaveLength(3);
    expect(screen.getAllByRole('group', { name: 'Auth' })).toHaveLength(3);
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeEnabled();
    expect(providerOptionNames().some(name => name.includes('Triage requires max_tokens: 200; OpenAI Codex Auth cannot honor this output cap'))).toBe(true);
    expect(screen.getByText(/Claude Auth uses prompt-requested JSON, validated by the strict parser/)).toBeInTheDocument();
    expect(screen.queryByText(/Last Resort \(Hardcoded\)/)).not.toBeInTheDocument();
  });

  it('links every slot to the admin Providers recovery controls', () => {
    renderPolicy({ enabled: true, groups: [group('oauth', 'not_connected')] });
    const links = screen.getAllByRole('link', { name: 'Manage connections and catalogue sync in AI Providers' });
    expect(links).toHaveLength(3);
    for (const link of links) expect(link).toHaveAttribute('href', '/admin/settings?tab=ai&sub=Providers');
  });

  it('shows explicit API/Auth groups in all three slots and saves only an eligible model, with group identity', () => {
    const save = renderPolicy({ enabled: true, groups: [group('api_key'), group('oauth')] });
    expect(screen.getAllByRole('group', { name: 'API' })).toHaveLength(3);
    expect(screen.getAllByRole('group', { name: 'Auth' })).toHaveLength(3);
    const provider = screen.getByRole('combobox', { name: 'Primary provider' });
    fireEvent.change(provider, { target: { value: JSON.stringify(['claude', 'api_key']) } });
    expect(save).not.toHaveBeenCalled();
    const model = screen.getByRole('combobox', { name: 'Primary model' });
    expect(model).toHaveValue('');
    fireEvent.change(model, { target: { value: 'same' } });
    expect(save).toHaveBeenCalledWith('claude', 'same', undefined);
    expect(screen.getByText('Auth · claude · same')).toBeInTheDocument();
  });

  it.each([
    ['not_connected', 'Connect a subscription in AI Providers.'],
    ['flag_off', 'Subscription calls disabled.'],
    ['inactive', 'Provider inactive.'],
    ['reauth_required', 'Reauthentication required.'],
    ['disconnected', 'Subscription disconnected.'],
    ['no_compatible_models', 'No compatible Chat models. Sync the catalogue in AI Providers.'],
  ])('keeps unavailable saved Auth values and explains %s without hover', (reason, message) => {
    renderPolicy({ enabled: true, groups: [group('api_key'), group('oauth', reason as ChatListGroup['reason'])] });
    expect(screen.getByText('Auth · claude · same')).toBeInTheDocument();
    expect(screen.getAllByText(message).length).toBeGreaterThan(0);
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeDisabled();
  });

  it('disables keyless API choices, inactive models and both pickers while saving', () => {
    renderPolicy({ enabled: true, groups: [group('api_key', 'api_key_absent'), group('oauth')] } as ChatListPolicy, { isSaving: true });
    expect(within(screen.getAllByRole('group', { name: 'API' })[0]).getByRole('option')).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Primary provider' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Primary model' })).toBeDisabled();
    expect(providerOptionNames().some(name => name.includes('API key required'))).toBe(true);
  });
});
