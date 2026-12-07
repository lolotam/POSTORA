import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import '@/i18n';
import { DefaultModelSelector } from './DefaultModelSelector';
import type { ChatListGroup, ChatListPolicy } from '@/features/ai-providers/infrastructure/chatListGateway';

vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke: vi.fn(async () => ({ data: { enabled: false, providers: [] }, error: null })) } } }));
vi.mock('@/hooks/useOpenRouterModels', () => ({ useOpenRouterModels: () => ({ data: [] }), extractSeries: () => '', formatPrice: () => '' }));

const usable: ChatListGroup = {
  provider_code: 'openai', auth_method: 'oauth', name: 'OpenAI Codex subscription', reason: null, synced_at: null,
  models: [{ model_id: 'gpt-5.6-luna', name: 'gpt-5.6-luna', provisional: false, reason: null }],
};
const unusable: ChatListGroup = {
  provider_code: 'claude', auth_method: 'oauth', name: 'Claude subscription', reason: 'not_connected', synced_at: null,
  models: [{ model_id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', provisional: false, reason: null }],
};

function renderPolicy(groups: ChatListGroup[]) {
  const policy: ChatListPolicy = { enabled: true, groups };
  render(<QueryClientProvider client={new QueryClient()}><DefaultModelSelector
    category="chat" capability="chat" title="Chat Models" description="" icon={Bot}
    providers={[]} models={[]} currentDefault={{ provider_code: 'openai', model_id: 'gpt-5.6-luna', auth_method: 'oauth' }}
    currentFallback={null} currentFallback2={null} onSetDefault={vi.fn()} onSetFallback={vi.fn()} onSetFallback2={vi.fn()}
    textListPolicy={policy}
  /></QueryClientProvider>);
  return screen.getByRole('combobox', { name: 'Primary provider' });
}

describe('provider picker status', () => {
  it('prints no reason list under the dropdown', () => {
    renderPolicy([usable, unusable]);
    expect(screen.queryByRole('list', { name: /availability/ })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('list')).toHaveLength(0);
  });

  it('marks a usable provider green and leaves it selectable', () => {
    const provider = renderPolicy([usable, unusable]);
    const option = within(provider).getByRole('option', { name: /Auth · OpenAI Codex subscription/ });
    expect(option).toBeEnabled();
    expect(option).toHaveAttribute('data-status', 'green');
  });

  it('keeps an unusable provider visible, disabled, and explains itself inside the option', () => {
    const provider = renderPolicy([usable, unusable]);
    const option = within(provider).getByRole('option', { name: /Connect a subscription in AI Providers/ });
    expect(option).toBeDisabled();
    expect(option).toHaveAttribute('data-status', 'red');
    expect(option).toHaveAttribute('title', 'Connect a subscription in AI Providers.');
    expect(option.getAttribute('aria-label')).toContain('Auth · Claude subscription (claude)');
    expect(option.getAttribute('aria-label')).toContain('unavailable');
  });

  it('keeps the selected model line and the AI Providers link', () => {
    renderPolicy([usable, unusable]);
    expect(screen.getByText('Auth · openai · gpt-5.6-luna')).toBeInTheDocument();
    const link = screen.getAllByRole('link', { name: 'Manage connections and catalogue sync in AI Providers' });
    expect(link.length).toBeGreaterThan(0);
    expect(link[0]).toHaveAttribute('href', '/admin/settings?tab=ai&sub=Providers');
  });
});
