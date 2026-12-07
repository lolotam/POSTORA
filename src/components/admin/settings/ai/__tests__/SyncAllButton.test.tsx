import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@/i18n';
import { SyncAllButton } from '../SyncAllButton';

// WHY this suite mocks the network and not the hooks
// The hooks are the thing under test here: the button decides which providers
// to sync, and the mutation decides which of them to skip. Mocking the hooks
// would hide exactly that, so the mock sits at the supabase client, which is
// the boundary the whole app talks through.

type InvokeResult = { data: unknown; error: null };

const { invoke, from } = vi.hoisted(() => ({
  invoke: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    functions: { invoke },
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
    from,
  },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/** A table builder that answers every chain with the rows of its table. */
function tableBuilder(rows: unknown[]) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'or', 'eq', 'order', 'range', 'limit']) {
    builder[method] = () => builder;
  }
  builder.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve({ data: rows, error: null }).then(resolve);
  return builder;
}

const providerRows = [
  { id: 'prov-vercel', provider_code: 'vercel', name: 'Vercel', is_active: true },
  { id: 'prov-openrouter', provider_code: 'openrouter', name: 'OpenRouter', is_active: true },
  { id: 'prov-deepseek', provider_code: 'deepseek', name: 'DeepSeek', is_active: false },
  { id: 'prov-higgsfield', provider_code: 'higgsfield', name: 'Higgsfield', is_active: true },
];

const capability = (provider_code: string, oauth_provider: string, status: string, active: boolean, models: string[]) => ({
  provider_code, oauth_provider, name: provider_code, active, status,
  account_label: null, expires_at: null, models,
});

const claudeCapability = capability('claude', 'anthropic', 'connected', true, ['claude-sonnet-4-5']);
const codexCapability = capability('openai', 'openai-codex', 'connected', true, ['gpt-5.2-codex']);
const inactiveCapability = capability('minimax', 'minimax-code', 'connected', false, ['MiniMax-M3.1-Flash']);
const unconnectedCapability = capability('moonshot', 'kimi-coding', 'not_connected', true, []);

function installNetwork(overrides: {
  hasKey?: (code: string) => boolean;
  fail?: (fn: string, action: unknown) => boolean;
} = {}) {
  from.mockImplementation((table: string) => tableBuilder(table === 'ai_providers' ? providerRows : []));
  invoke.mockImplementation(async (fn: string, opts?: { body?: Record<string, unknown> }): Promise<InvokeResult> => {
    const action = opts?.body?.action;
    const providerCode = String(opts?.body?.provider_code ?? '');
    if (overrides.fail?.(fn, action)) return { data: { error: 'catalogue unavailable' }, error: null };
    if (fn === 'ai-provider-auth' && action === 'capabilities') {
      return {
        data: {
          enabled: true,
          providers: [claudeCapability, codexCapability, inactiveCapability, unconnectedCapability],
        },
        error: null,
      };
    }
    if (fn === 'ai-provider-auth' && action === 'sync_models') {
      return { data: { models: 2, synced_at: '2026-12-01T00:00:00.000Z', error: null }, error: null };
    }
    if (fn === 'ai-config' && action === 'check-service-key') {
      return { data: { has_key: overrides.hasKey ? overrides.hasKey(providerCode) : true }, error: null };
    }
    if (fn === 'ai-config' && action === 'sync-models') {
      return {
        data: {
          added: 1, updated: 0, deactivated: 0, kept_in_use: [],
          skipped_by_type: {}, synced_at: '2026-12-01T00:00:00.000Z', dry_run: false,
        },
        error: null,
      };
    }
    if (fn === 'higgsfield-oauth') return { data: { success: true }, error: null };
    return { data: {}, error: null };
  });
}

function renderButton() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  render(
    <QueryClientProvider client={queryClient}>
      <SyncAllButton />
    </QueryClientProvider>,
  );
  return { queryClient, invalidate };
}

/** Waits for the capabilities read, so the button's targets are the real ones. */
async function waitForCapabilities(queryClient: QueryClient) {
  await waitFor(() => expect(queryClient.getQueryData(['ai-provider-auth'])).toBeDefined());
}

describe('Sync all models', () => {
  beforeEach(() => {
    invoke.mockReset();
    from.mockReset();
    installNetwork();
  });

  it('syncs the API key, subscription and Higgsfield catalogues and labels every row', async () => {
    const { queryClient } = renderButton();
    await waitForCapabilities(queryClient);
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    const calls = invoke.mock.calls.map(call => [call[0], (call[1] as { body?: Record<string, unknown> } | undefined)?.body]);
    // The subscription catalogue goes through the ai-provider-auth action.
    expect(calls.some(([fn, body]) => fn === 'ai-provider-auth' && body?.action === 'sync_models')).toBe(true);
    // The API key catalogues go through the ai-config action.
    expect(calls.some(([fn, body]) => fn === 'ai-config' && body?.action === 'sync-models')).toBe(true);
    // Higgsfield keeps its own action.
    expect(calls.some(([fn]) => fn === 'higgsfield-oauth')).toBe(true);

    // Every row names the credential kind it syncs through.
    expect(screen.getByText(/vercel \(API key\)/)).toBeInTheDocument();
    expect(screen.getByText(/claude \(Subscription\)/)).toBeInTheDocument();
    expect(screen.getByText(/higgsfield \(Higgsfield\)/)).toBeInTheDocument();
  });

  it('never targets a provider the admin switched off or a subscription that is not connected', async () => {
    const { queryClient } = renderButton();
    await waitForCapabilities(queryClient);
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    const calls = invoke.mock.calls.map(call => [call[0], (call[1] as { body?: Record<string, unknown> } | undefined)?.body]);
    // The switched-off provider is not a target at all.
    expect(calls.some(([fn, body]) => fn === 'ai-config' && body?.provider_code === 'deepseek')).toBe(false);
    // The subscription that is not connected is not a target either.
    expect(calls.some(([fn, body]) => fn === 'ai-provider-auth' && body?.oauth_provider === 'kimi-coding')).toBe(false);
    // The provider the admin switched off is not a target, whatever its status.
    expect(calls.some(([fn, body]) => fn === 'ai-provider-auth' && body?.oauth_provider === 'minimax-code')).toBe(false);
  });

  it('skips a provider without an API key instead of reporting it as an error', async () => {
    installNetwork({ hasKey: code => code !== 'openrouter' });
    const { queryClient } = renderButton();
    await waitForCapabilities(queryClient);
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    const row = screen.getByText(/openrouter \(API key\)/);
    expect(row.closest('li')).toHaveAttribute('data-status', 'skipped');
    expect(screen.getByText(/No API key configured/)).toBeInTheDocument();
    // The other providers still went through.
    const calls = invoke.mock.calls.map(call => [call[0], (call[1] as { body?: Record<string, unknown> } | undefined)?.body]);
    expect(calls.some(([fn, body]) => fn === 'ai-config' && body?.action === 'sync-models' && body?.provider_code === 'vercel')).toBe(true);
  });

  it('keeps going when one provider fails and shows the failure', async () => {
    installNetwork({ fail: fn => fn === 'higgsfield-oauth' });
    const { queryClient } = renderButton();
    await waitForCapabilities(queryClient);
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    expect(screen.getByText(/catalogue unavailable/)).toBeInTheDocument();
    const calls = invoke.mock.calls.map(call => call[0]);
    expect(calls).toContain('ai-config');
    expect(calls).toContain('ai-provider-auth');
  });

  it('refreshes the subscription and the provider health reads after the sync', async () => {
    const { queryClient, invalidate } = renderButton();
    await waitForCapabilities(queryClient);
    fireEvent.click(screen.getByRole('button', { name: /Sync all models/ }));

    await waitFor(() => expect(screen.getByRole('list', { name: 'Sync all results' })).toBeInTheDocument());
    const keys = invalidate.mock.calls.map(call => (call[0] as { queryKey: unknown }).queryKey);
    expect(keys).toContainEqual(['ai-config']);
    expect(keys).toContainEqual(['ai-provider-auth']);
    expect(keys).toContainEqual(['ai-provider-health']);
    expect(keys).toContainEqual(['ai-chat-list-policy']);
  });
});
