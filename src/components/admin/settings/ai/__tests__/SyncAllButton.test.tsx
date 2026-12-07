import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';
import { SyncAllButton } from '../SyncAllButton';

type InvokeResult = { data: { success?: boolean; error?: string }; error: null };

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn(async (_fn: string, _body?: unknown): Promise<InvokeResult> => ({ data: { success: true }, error: null })),
}));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke } } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/hooks/ai-config/useAiProviderAuth', () => ({
  useAiProviderAuthCapabilities: () => ({
    data: {
      enabled: true,
      providers: [{ provider_code: 'openai', oauth_provider: 'openai-codex', status: 'connected' }],
    },
  }),
}));
vi.mock('@/hooks/useAIConfiguration', () => ({
  useAIConfiguration: () => ({ data: { providers: [{ provider_code: 'higgsfield' }] } }),
}));

function renderButton() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SyncAllButton />
    </QueryClientProvider>,
  );
}

describe('Sync all models', () => {
  it('runs every provider sync and reports each result', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    const targets = invoke.mock.calls.map(call => call[0]);
    expect(targets).toContain('ai-config');
    expect(targets).toContain('ai-provider-auth');
    expect(targets).toContain('higgsfield-oauth');
    const oauthCall = invoke.mock.calls.find(call => call[0] === 'ai-provider-auth');
    expect(oauthCall?.[1]).toMatchObject({ body: { action: 'sync_models', oauth_provider: 'openai-codex' } });
    const apiCalls = invoke.mock.calls.filter(call => call[0] === 'ai-config');
    expect(apiCalls.some(call => (call[1] as { body?: { provider_code?: string } })?.body?.provider_code === 'openrouter')).toBe(true);
    expect(apiCalls.some(call => (call[1] as { body?: { provider_code?: string } })?.body?.provider_code === 'vercel')).toBe(true);
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(1);
  });

  it('keeps going when one provider fails and shows the failure', async () => {
    invoke.mockImplementation(async (name: string): Promise<InvokeResult> => (
      name === 'higgsfield-oauth' ? { data: { error: 'catalogue unavailable' }, error: null } : { data: { success: true }, error: null }
    ));
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    expect(screen.getByText(/catalogue unavailable/)).toBeInTheDocument();
    expect(invoke.mock.calls.some(call => call[0] === 'ai-config')).toBe(true);
    invoke.mockImplementation(async (): Promise<InvokeResult> => ({ data: { success: true }, error: null }));
  });
});
