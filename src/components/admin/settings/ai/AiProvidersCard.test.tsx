import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FunctionsHttpError } from '@supabase/supabase-js';
import { AiProvidersCard } from './AiProvidersCard';
import i18n from '@/i18n';

// The card reads the provider catalogue and the key status from the network,
// so the boundary is the supabase client.
const { invoke, tables, failures } = vi.hoisted(() => ({
  invoke: vi.fn(),
  failures: new Set<string>(),
  tables: {
    ai_providers: [] as unknown[],
    ai_models: [] as unknown[],
    system_settings: [] as unknown[],
  },
}));

vi.mock('@/integrations/supabase/client', () => {
  const builder = (table: string) => {
    const value = { data: tables[table as keyof typeof tables] ?? [], error: failures.has(table) ? { message: "temporary read failure" } : null };
    // The catalogue readers filter by credential kind, so `eq` keeps the chain.
    const chain = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      or: () => Promise.resolve(value),
      order: () => chain,
      range: (from: number, to: number) => Promise.resolve({ ...value, data: value.data.slice(from, to + 1) }),
      then: (resolve: (response: typeof value) => unknown) => Promise.resolve(value).then(resolve),
    };
    return chain;
  };
  return {
    supabase: {
      auth: { getSession: async () => ({ data: { session: { user: { id: 'admin-1' } } } }) },
      from: builder,
      functions: { invoke },
    },
  };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const claudeProvider = {
  id: 'prov-claude',
  provider_code: 'claude',
  name: 'Anthropic API',
  api_endpoint: 'https://api.anthropic.com/v1',
  api_key_env_var: 'ANTHROPIC_API_KEY',
  api_type: 'anthropic',
  supports_streaming: true,
  is_active: true,
};

const openaiProvider = {
  id: 'prov-openai',
  provider_code: 'openai',
  name: 'OpenAI',
  api_endpoint: 'https://api.openai.com/v1',
  api_key_env_var: 'OPENAI_API_KEY',
  api_type: 'openai',
  supports_streaming: true,
  is_active: true,
};

const claudeModel = (id: string, modelId: string, name: string, authMethod: 'api_key' | 'oauth' = 'api_key') => ({
  id,
  provider_id: 'prov-claude',
  model_id: modelId,
  name,
  description: null,
  capabilities: ['chat'],
  context_limit: null,
  is_active: true,
  cost_per_1m_input_tokens: null,
  cost_per_1m_output_tokens: null,
  auth_method: authMethod,
  ai_providers: { provider_code: 'claude', name: 'Anthropic API' },
});

/** The subscription the admin connected: Anthropic, with an API key of its own. */
const claudeCapability = {
  provider_code: 'claude',
  oauth_provider: 'anthropic',
  name: 'Anthropic (Claude)',
  active: true,
  status: 'connected',
  account_label: 'me@example.com',
  expires_at: '2026-12-01T00:00:00.000Z',
  models: ['claude-sonnet-4-5'],
  has_api_key: false,
};

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AiProvidersCard />
    </QueryClientProvider>,
  );
}

async function openClaudeDialog() {
  fireEvent.click(screen.getByRole('heading', { name: 'Anthropic API' }));
  return screen.findByRole('dialog');
}

describe('AiProvidersCard', () => {
  it('renders standalone services once when health identities exist in the provider table', async () => {
    tables.ai_providers.push({ ...openaiProvider, id: 'service-firecrawl', provider_code: 'firecrawl', name: 'Firecrawl' },
      { ...openaiProvider, id: 'service-apify', provider_code: 'apify', name: 'Apify' });
    renderCard();
    await screen.findByRole('heading', { name: 'Anthropic API' });
    expect(screen.getAllByText('Firecrawl')).toHaveLength(1);
    expect(screen.getAllByText('Apify')).toHaveLength(1);
  });
  it('translates both catalogue credential badges when Arabic is selected', async () => {
    await i18n.changeLanguage('ar');
    try {
      renderCard();
      await screen.findByRole('heading', { name: 'Anthropic API' });
      const dialog = await openClaudeDialog();
      expect(within(dialog).getByText(i18n.t('adminai:credentialOauth'))).toBeInTheDocument();
      expect(within(dialog).getByText(i18n.t('adminai:credentialApiKey'))).toBeInTheDocument();
    } finally { await i18n.changeLanguage('en'); }
  });
  beforeEach(() => {
    invoke.mockReset();
    failures.clear();
    tables.ai_providers = [claudeProvider, openaiProvider];
    tables.ai_models = [
      claudeModel('m-1', 'claude-sonnet-4-5', 'Claude Sonnet 4.5', 'oauth'),
      claudeModel('m-2', 'claude-haiku-4-5', 'Claude Haiku 4.5'),
    ];
    tables.system_settings = [];
    invoke.mockImplementation(async (fn: string, args: { body: Record<string, unknown> }) => {
      if (fn === 'ai-provider-auth') {
        return { data: { enabled: true, providers: [claudeCapability] }, error: null };
      }
      if (args?.body?.action === 'check-service-key') {
        // Neither provider has an API key of its own.
        return { data: { has_key: false }, error: null };
      }
      return { data: {}, error: null };
    });
  });

  it('shows a subscription-connected provider as an auth provider, not as a missing API key', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('Anthropic API')).toBeInTheDocument());

    // Only the provider with a connected subscription carries the auth badge.
    await waitFor(() => expect(screen.getAllByText('auth')).toHaveLength(1));
    expect(screen.getByText('2/2')).toBeInTheDocument();
  });

  it('offers only the listed models the subscription can call', async () => {
    renderCard();
    await waitFor(() => expect(screen.getByText('Anthropic API')).toBeInTheDocument());

    const dialog = await openClaudeDialog();
    // The list under the picker names every catalogue row.
    expect(within(dialog).getByText('Claude Haiku 4.5')).toBeInTheDocument();
    expect(within(dialog).getByText('Claude Sonnet 4.5')).toBeInTheDocument();

    const modelTrigger = within(dialog).getByRole('combobox');
    fireEvent.pointerDown(modelTrigger, { button: 0, buttons: 1, pointerType: 'mouse' });
    fireEvent.click(modelTrigger);

    // The picker offers only the OAuth rows; the API-key row stays visible in
    // the shared catalogue list without becoming a subscription choice.
    const options = await screen.findAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['claude-sonnet-4-5']);
  });

  it.each(['current', 'legacy'] as const)('reads the %s API-key sync timestamp', async (kind) => {
    const at = '2026-11-13T11:42:00Z';
    tables.system_settings = [{
      key: kind === 'current' ? 'model_catalog_synced_at_claude_api_key' : 'model_catalog_synced_at_claude',
      value: { at },
    }, { key: ["model_catalog_synced_at_claude", "oauth"].join("_"), value: { at: '2026-10-01T00:00:00Z' } }];
    renderCard();
    await screen.findByText('Anthropic API');
    const dialog = await openClaudeDialog();
    expect(within(dialog).getByText(`Last synced ${new Date(at).toLocaleString()}`)).toBeInTheDocument();

  });

  it('opens the dialog instead of running the API key test for a subscription-only provider', async () => {
    renderCard();
    await waitFor(() => expect(screen.getAllByText('auth')).toHaveLength(1));

    const claudeTile = screen.getByRole('heading', { name: 'Anthropic API' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(claudeTile).getByRole('button', { name: /Test/ }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'test-connection' }),
    }));
  });

  it('runs the API key test when the subscription says the provider also has a key', async () => {
    // The capability knows about the key even though the separate key-status
    // read reports none, so the tile's own test still runs.
    invoke.mockImplementation(async (fn: string, args: { body: Record<string, unknown> }) => {
      if (fn === 'ai-provider-auth') {
        return { data: { enabled: true, providers: [{ ...claudeCapability, has_api_key: true }] }, error: null };
      }
      if (args?.body?.action === 'check-service-key') return { data: { has_key: false }, error: null };
      return { data: { success: true, latency: 5 }, error: null };
    });
    renderCard();
    await waitFor(() => expect(screen.getAllByText('auth')).toHaveLength(1));

    const claudeTile = screen.getByRole('heading', { name: 'Anthropic API' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(claudeTile).getByRole('button', { name: /Test/ }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'test-connection', provider_id: 'prov-claude' }),
    })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('runs the API key test when the key-status read failed and the subscription does not say', async () => {
    // An older ai-provider-auth sends no has_api_key, so only the failed read is left.
    const { has_api_key: _omitted, ...capabilityWithoutKeyField } = claudeCapability;
    invoke.mockImplementation(async (fn: string, args: { body: Record<string, unknown> }) => {
      if (fn === 'ai-provider-auth') {
        return { data: { enabled: true, providers: [capabilityWithoutKeyField] }, error: null };
      }
      if (args?.body?.action === 'check-service-key') return { data: null, error: { message: 'boom' } };
      return { data: { success: true, latency: 5 }, error: null };
    });
    renderCard();
    await waitFor(() => expect(screen.getAllByText('auth')).toHaveLength(1));

    const claudeTile = screen.getByRole('heading', { name: 'Anthropic API' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(claudeTile).getByRole('button', { name: /Test/ }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'test-connection', provider_id: 'prov-claude' }),
    })));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('offers the model sync on the AtlasCloud card', async () => {
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-atlas', provider_code: 'atlascloud', name: 'AtlasCloud' }];
    renderCard();
    await screen.findByRole('heading', { name: 'AtlasCloud' });
    const tile = screen.getByRole('heading', { name: 'AtlasCloud' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'sync-models', provider_code: 'atlascloud' }),
    })));
  });


  it('a provider whose catalogue cannot be synced has no Sync button', async () => {
    // A provider outside the syncable list must not offer a sync at all:
    // clicking it could only fail.
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-kimi', provider_code: 'kimi-coding', name: 'Kimi Coding' }];
    renderCard();
    await screen.findByRole('heading', { name: 'Kimi Coding' });
    const tile = screen.getByRole('heading', { name: 'Kimi Coding' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    expect(within(tile).queryByRole('button', { name: /Sync/ })).not.toBeInTheDocument();
  });

  it('the Sync button on a provider card never opens the provider dialog', async () => {
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-atlas', provider_code: 'atlascloud', name: 'AtlasCloud' }];
    renderCard();
    await screen.findByRole('heading', { name: 'AtlasCloud' });
    const tile = screen.getByRole('heading', { name: 'AtlasCloud' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'sync-models', provider_code: 'atlascloud' }),
    })));
    // The sync button belongs to the tile, not to the dialog: a click on it
    // must not open the provider dialog behind it.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('a refused model sync is reported as an error and never as a success', async () => {
    toast.error.mockClear();
    toast.success.mockClear();
    invoke.mockImplementation(async (fn: string, args: { body: Record<string, unknown> }) => {
      if (fn === 'ai-provider-auth') return { data: { enabled: true, providers: [claudeCapability] }, error: null };
      if (args?.body?.action === 'check-service-key') return { data: { has_key: false }, error: null };
      if (args?.body?.action === 'sync-models') {
        return { data: { error: 'A provider check or model sync is already running. Try again later.' }, error: null };
      }
      return { data: {}, error: null };
    });
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-atlas', provider_code: 'atlascloud', name: 'AtlasCloud' }];
    renderCard();
    await screen.findByRole('heading', { name: 'AtlasCloud' });
    const tile = screen.getByRole('heading', { name: 'AtlasCloud' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'A provider check or model sync is already running. Try again later.'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('a second sync cannot start while the first one is still running', async () => {
    toast.error.mockClear();
    let syncs = 0;
    let release!: () => void;
    invoke.mockImplementation(async (fn: string, args: { body: Record<string, unknown> }) => {
      if (fn === 'ai-provider-auth') return { data: { enabled: true, providers: [claudeCapability] }, error: null };
      if (args?.body?.action === 'check-service-key') return { data: { has_key: false }, error: null };
      if (args?.body?.action === 'sync-models') {
        syncs++;
        await new Promise<void>((resolve) => { release = resolve; });
        return { data: {}, error: null };
      }
      return { data: {}, error: null };
    });
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-atlas', provider_code: 'atlascloud', name: 'AtlasCloud' }];
    renderCard();
    await screen.findByRole('heading', { name: 'AtlasCloud' });
    const tile = screen.getByRole('heading', { name: 'AtlasCloud' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(within(tile).getByRole('button', { name: /Sync/ })).toBeDisabled());
    // The running sync owns the button, so a second click cannot start a
    // second sync of the same provider.
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    expect(syncs).toBe(1);
    release();
  });

  it('a refused Higgsfield catalogue sync is reported as an error', async () => {
    toast.error.mockClear();
    toast.success.mockClear();
    invoke.mockImplementation(async (fn: string) => {
      if (fn === 'ai-provider-auth') return { data: { enabled: true, providers: [claudeCapability] }, error: null };
      if (fn === 'higgsfield-oauth') {
        // The function refuses a sync that has no connected account with a 409
        // and a body; supabase-js hands that back as a FunctionsHttpError whose
        // context carries the response.
        return {
          data: null,
          error: new FunctionsHttpError(
            new Response(JSON.stringify({ error: 'HIGGSFIELD_NOT_CONNECTED' }), { status: 409 }),
          ),
        };
      }
      return { data: { has_key: false }, error: null };
    });
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-hf', provider_code: 'higgsfield', name: 'Higgsfield Hub' }];
    renderCard();
    await screen.findByRole('heading', { name: 'Higgsfield Hub' });
    const tile = screen.getByRole('heading', { name: 'Higgsfield Hub' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('HIGGSFIELD_NOT_CONNECTED'));
    expect(toast.success).not.toHaveBeenCalled();
  });
  it('syncs the Higgsfield catalogue through its own OAuth action, not the model sync', async () => {
    tables.ai_providers = [claudeProvider, { ...openaiProvider, id: 'prov-hf', provider_code: 'higgsfield', name: 'Higgsfield Hub' }];
    renderCard();
    await screen.findByRole('heading', { name: 'Higgsfield Hub' });
    const tile = screen.getByRole('heading', { name: 'Higgsfield Hub' }).closest('[class*="space-y-1.5"]') as HTMLElement;
    fireEvent.click(within(tile).getByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('higgsfield-oauth', expect.objectContaining({
      body: expect.objectContaining({ action: 'sync_models', scope_kind: 'platform' }),
    })));
    expect(invoke).not.toHaveBeenCalledWith('ai-config', expect.objectContaining({
      body: expect.objectContaining({ action: 'sync-models', provider_code: 'higgsfield' }),
    }));
  });
});


it('round5 configuration read failure offers retry without migration advice', async () => {
  tables.ai_providers = [claudeProvider];
  failures.add('ai_models');
  renderCard();
  await screen.findByRole('alert');
  expect(screen.queryByText(/Apply the database migration/)).not.toBeInTheDocument();
  failures.clear();
  fireEvent.click(screen.getByRole('button', { name: /retry/i }));
  await screen.findByRole('heading', { name: 'Anthropic API' });
});
