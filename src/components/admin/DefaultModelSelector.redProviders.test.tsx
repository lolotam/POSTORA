import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import '@/i18n';
import { DefaultModelSelector } from './DefaultModelSelector';

// WHY this suite exists
// A provider that cannot serve the category used to show a red dot and
// nothing else: the admin saw that something was wrong and had to guess what.
// The reason now travels with the option, in the text the admin reads and in
// the option's accessible name.

const { invoke, caps } = vi.hoisted(() => ({
  invoke: vi.fn(),
  caps: { current: { enabled: false, providers: [] as unknown[] } },
}));

vi.mock('@/integrations/supabase/client', () => ({
  supabase: { functions: { invoke } },
}));

vi.mock('@/hooks/useOpenRouterModels', () => ({
  useOpenRouterModels: () => ({ data: [], isLoading: false }),
  extractSeries: (id: string) => id.split('/')[0] || 'unknown',
  formatPrice: () => 'Free',
}));

const providers = [
  {
    id: 'prov-openai', provider_code: 'openai', name: 'OpenAI',
    api_endpoint: '', api_key_env_var: '', api_type: '', supports_streaming: true, is_active: true,
  },
  {
    id: 'prov-claude', provider_code: 'claude', name: 'Anthropic API',
    api_endpoint: '', api_key_env_var: '', api_type: '', supports_streaming: true, is_active: true,
  },
  {
    // The admin switched this provider off: it is not waiting for a catalogue.
    id: 'prov-mistral', provider_code: 'mistral', name: 'Mistral',
    api_endpoint: '', api_key_env_var: '', api_type: '', supports_streaming: true, is_active: false,
  },
] as never;

// Only the OpenAI provider carries a model for the Chat category, so the
// Anthropic API provider has none and cannot serve it.
const models = [
  {
    id: 'model-gpt', provider_id: 'prov-openai', model_id: 'gpt-4o-mini', name: 'GPT-4o mini',
    description: null, capabilities: ['chat'], context_limit: null, is_active: true,
    cost_per_1m_input_tokens: null, cost_per_1m_output_tokens: null,
    ai_providers: { provider_code: 'openai', name: 'OpenAI' },
  },
] as never;

const claudeCapability = {
  provider_code: 'claude',
  oauth_provider: 'anthropic',
  name: 'Anthropic (Claude)',
  active: true,
  status: 'connected',
  account_label: 'me@example.com',
  expires_at: '2026-12-01T00:00:00.000Z',
  // Connected, but the catalogue carries no model yet.
  models: [],
};

const REASON = 'No compatible models. Sync the catalogue in AI Providers.';

function renderSelector() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <DefaultModelSelector
        category="chat"
        capability="chat"
        title="Chat Models"
        description=""
        icon={Bot}
        providers={providers}
        models={models}
        currentDefault={null}
        currentFallback={null}
        currentFallback2={null}
        onSetDefault={vi.fn()}
        onSetFallback={vi.fn()}
        onSetFallback2={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return screen.getByText('Primary').closest('div.space-y-2') as HTMLElement;
}

async function openProviderDropdown(primarySection: HTMLElement) {
  await waitFor(() => expect(invoke).toHaveBeenCalled());
  const providerTrigger = within(primarySection).getByRole('combobox');
  fireEvent.pointerDown(providerTrigger, { button: 0, buttons: 1, pointerType: 'mouse' });
  fireEvent.click(providerTrigger);
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
}

describe('DefaultModelSelector — a provider that cannot serve the category', () => {
  it('shows the reason inside the option and names it in the accessible name', async () => {
    caps.current = { enabled: false, providers: [] };
    invoke.mockReset();
    invoke.mockImplementation(async () => ({ data: caps.current, error: null }));

    const primarySection = renderSelector();
    await openProviderDropdown(primarySection);

    const option = screen.getByRole('option', { name: new RegExp(`^Anthropic API`) });
    // The provider carries no model for this category, so it is red.
    expect(option).toHaveAttribute('data-status', 'red');
    expect(option).toHaveAttribute('aria-disabled', 'true');
    // The reason is visible in the option, not only in a tooltip.
    expect(within(option).getByText(REASON)).toBeInTheDocument();
    // And it travels with the option's accessible name.
    expect(option.getAttribute('aria-label')).toContain(REASON);
    expect(option.getAttribute('title')).toBe(REASON);
  });

  it('keeps a provider with a usable model green', async () => {
    caps.current = { enabled: false, providers: [] };
    invoke.mockReset();
    invoke.mockImplementation(async () => ({ data: caps.current, error: null }));

    const primarySection = renderSelector();
    await openProviderDropdown(primarySection);

    const option = screen.getByRole('option', { name: /^OpenAI/ });
    expect(option).toHaveAttribute('data-status', 'green');
    expect(option).toBeEnabled();
    expect(within(option).queryByText(REASON)).not.toBeInTheDocument();
  });

  it('tells an inactive provider it is switched off instead of blaming its catalogue', async () => {
    caps.current = { enabled: false, providers: [] };
    invoke.mockReset();
    invoke.mockImplementation(async () => ({ data: caps.current, error: null }));

    const primarySection = renderSelector();
    await openProviderDropdown(primarySection);

    const option = screen.getByRole('option', { name: new RegExp(`^Mistral`) });
    expect(option).toHaveAttribute('data-status', 'red');
    expect(option).toHaveAttribute('aria-disabled', 'true');
    // The provider is switched off, so the no-models reason would be a lie.
    expect(within(option).getByText('Provider inactive.')).toBeInTheDocument();
    expect(within(option).queryByText(REASON)).not.toBeInTheDocument();
    expect(option.getAttribute('aria-label')).toContain('Provider inactive.');
  });

  it('marks a connected subscription without a model red and explains it', async () => {
    caps.current = { enabled: true, providers: [claudeCapability] };
    invoke.mockReset();
    invoke.mockImplementation(async () => ({ data: caps.current, error: null }));

    const primarySection = renderSelector();
    await openProviderDropdown(primarySection);

    const option = screen.getByRole('option', { name: /Anthropic \(Claude\) — subscription/ });
    // A connected subscription with no model yet cannot serve the category.
    expect(option).toHaveAttribute('data-status', 'red');
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(within(option).getByText(REASON)).toBeInTheDocument();
    expect(option.getAttribute('aria-label')).toContain(REASON);
  });
});
