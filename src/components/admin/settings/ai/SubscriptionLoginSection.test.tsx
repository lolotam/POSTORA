import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { SubscriptionLoginSection } from './SubscriptionLoginSection';

const h = vi.hoisted(() => ({
  caps: { enabled: true, providers: [] as Array<Record<string, unknown>> } as unknown,
  capsError: null as Error | null,
  start: vi.fn(),
  finish: vi.fn(),
  startDevice: vi.fn(),
  pollDevice: vi.fn(),
  cancelDevice: vi.fn(),
  disconnect: vi.fn(),
  test: vi.fn(),
}));

vi.mock('@/hooks/ai-config/useAiProviderAuth', () => ({
  useAiProviderAuthCapabilities: () => ({ data: h.caps, error: h.capsError }),
  useStartAiOAuth: () => ({ mutateAsync: h.start, isPending: false }),
  useFinishAiOAuth: () => ({ mutateAsync: h.finish, isPending: false }),
  useStartDeviceAiOAuth: () => ({ mutateAsync: h.startDevice, isPending: false }),
  usePollAiOAuth: () => ({ mutateAsync: h.pollDevice, isPending: false }),
  useCancelDeviceAiOAuth: () => ({ mutateAsync: h.cancelDevice, isPending: false }),
  useDisconnectAiOAuth: () => ({ mutateAsync: h.disconnect, isPending: false }),
  useTestAiOAuth: () => ({ mutateAsync: h.test, isPending: false }),
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const claudeNotConnected = {
  provider_code: 'claude',
  oauth_provider: 'anthropic',
  name: 'Anthropic (Claude)',
  active: true,
  status: 'not_connected',
  account_label: null,
  expires_at: null,
  models: ['claude-sonnet-4-5', 'claude-opus-5'],
  flow: 'pkce_paste',
};

const claudeConnected = {
  ...claudeNotConnected,
  status: 'connected',
  account_label: 'me@example.com',
  expires_at: '2026-12-01T00:00:00.000Z',
};

const openrouterNotConnected = {
  provider_code: 'openrouter',
  oauth_provider: 'openrouter',
  name: 'OpenRouter',
  active: true,
  status: 'not_connected',
  account_label: null,
  expires_at: null,
  models: ['anthropic/claude-sonnet-4.5'],
  flow: 'pkce_callback',
};

describe('SubscriptionLoginSection', () => {
  // The callback flow navigates the tab, so the location is replaced for that
  // one test and put back afterwards.
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location');

  beforeEach(() => {
    h.caps = { enabled: true, providers: [claudeNotConnected] };
    h.capsError = null;
    h.start.mockReset();
    h.finish.mockReset();
    h.startDevice.mockReset();
    h.pollDevice.mockReset();
    h.cancelDevice.mockReset();
    h.cancelDevice.mockResolvedValue(undefined);
    h.disconnect.mockReset();
    h.test.mockReset();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
  });

  afterEach(() => {
    if (originalLocation) Object.defineProperty(window, 'location', originalLocation);
  });

  it('renders nothing while the feature is disabled and nothing is stored', () => {
    h.caps = { enabled: false, providers: [claudeNotConnected] };
    const { container } = render(<SubscriptionLoginSection providerCode="claude" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a capabilities read that failed instead of an empty section', () => {
    h.caps = undefined;
    h.capsError = new Error('AI_PROVIDER_AUTH_INVALID_RESPONSE');
    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.getByRole('alert')).toHaveTextContent('AI_PROVIDER_AUTH_INVALID_RESPONSE');
  });

  it('keeps a stored login usable and flags it as possibly stale when only a background refetch failed', () => {
    h.caps = { enabled: true, providers: [claudeConnected] };
    h.capsError = new Error('AI_PROVIDER_AUTH_INVALID_RESPONSE');
    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.queryByText(/AI_PROVIDER_AUTH_INVALID_RESPONSE/)).not.toBeInTheDocument();
    expect(screen.getByText(/may be out of date/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /disconnect/i })).toBeInTheDocument();
  });

  it('renders nothing for a provider the edge function does not offer yet', () => {
    // An older edge deploy knows Claude and ChatGPT only.
    h.caps = { enabled: true, providers: [claudeNotConnected] };
    const { container } = render(<SubscriptionLoginSection providerCode="openrouter" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps a stored login and its disconnect control visible while the feature is disabled', async () => {
    h.caps = { enabled: false, providers: [claudeConnected] };
    h.disconnect.mockResolvedValue(undefined);

    render(<SubscriptionLoginSection providerCode="claude" />);

    expect(screen.getByText(/me@example\.com/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open login/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Test$/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/i }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /Disconnect/i }));
    await waitFor(() => expect(h.disconnect).toHaveBeenCalledWith('anthropic'));
  });

  it('shows the provider login page as a link the admin opens', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    h.start.mockResolvedValue({ authorize_url: 'https://claude.ai/oauth/authorize?x=1' });

    render(<SubscriptionLoginSection providerCode="claude" />);
    fireEvent.click(screen.getByRole('button', { name: /Open login/i }));

    await waitFor(() => expect(h.start).toHaveBeenCalledWith('anthropic'));
    const link = await screen.findByRole('link', { name: /login page/i });
    expect(link).toHaveAttribute('href', 'https://claude.ai/oauth/authorize?x=1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('offers a new login after a failed finish instead of the spent link', async () => {
    h.start.mockResolvedValue({ authorize_url: 'https://claude.ai/oauth/authorize?x=1' });
    h.finish.mockRejectedValue(new Error('invalid_state'));

    render(<SubscriptionLoginSection providerCode="claude" />);
    fireEvent.click(screen.getByRole('button', { name: /Open login/i }));
    await screen.findByRole('link', { name: /login page/i });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'code#state' } });
    fireEvent.click(screen.getByRole('button', { name: /^Finish$/i }));

    expect(await screen.findByRole('button', { name: /Open login/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /login page/i })).not.toBeInTheDocument();
  });

  it('sends the pasted address and shows the connected account', async () => {
    h.finish.mockResolvedValue({ status: 'connected', account_label: 'me@example.com' });

    const { rerender } = render(<SubscriptionLoginSection providerCode="claude" />);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'http://localhost:53692/callback?code=c&state=s' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Finish$/i }));

    await waitFor(() =>
      expect(h.finish).toHaveBeenCalledWith({
        provider: 'anthropic',
        pasted: 'http://localhost:53692/callback?code=c&state=s',
      }),
    );

    // The capabilities query reports the new state.
    h.caps = { enabled: true, providers: [claudeConnected] };
    rerender(<SubscriptionLoginSection providerCode="claude" />);
    expect(await screen.findByText(/me@example\.com/)).toBeInTheDocument();
  });

  it('shows the account, a test model picker and a disconnect control once connected', async () => {
    h.caps = { enabled: true, providers: [claudeConnected] };
    h.disconnect.mockResolvedValue(undefined);

    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.getByText(/me@example\.com/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Disconnect/i })).toBeInTheDocument();

    // Without catalogue rows the picker falls back to the subscription's own
    // model list.
    const modelTrigger = screen.getByRole('combobox');
    fireEvent.pointerDown(modelTrigger, { button: 0, buttons: 1, pointerType: 'mouse' });
    fireEvent.click(modelTrigger);
    expect(await screen.findByRole('option', { name: 'claude-sonnet-4-5' })).toBeInTheDocument();
    // Radix marks the rest of the page aria-hidden while a select is open.
    fireEvent.keyDown(document.activeElement ?? modelTrigger, { key: 'Escape' });

    // Disconnecting asks first.
    fireEvent.click(screen.getByRole('button', { name: /Disconnect/i }));
    const dialog = await screen.findByRole('alertdialog');
    expect(h.disconnect).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: /Disconnect/i }));
    await waitFor(() => expect(h.disconnect).toHaveBeenCalledWith('anthropic'));
  });

  it('offers only the catalogue models the subscription can call', async () => {
    h.caps = { enabled: true, providers: [claudeConnected] };

    render(
      <SubscriptionLoginSection
        providerCode="claude"
        models={['claude-opus-5', 'claude-haiku-4-5', 'claude-sonnet-4-5']}
      />,
    );

    const modelTrigger = screen.getByRole('combobox');
    fireEvent.pointerDown(modelTrigger, { button: 0, buttons: 1, pointerType: 'mouse' });
    fireEvent.click(modelTrigger);

    // The subscription refuses a model its registry does not name, so the
    // catalogue row it cannot call is left out; the rest keep catalogue order.
    const options = await screen.findAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['claude-opus-5', 'claude-sonnet-4-5']);
  });

  it('tests the first callable catalogue model by default', async () => {
    h.test.mockResolvedValue({ ok: true, latency_ms: 42 });
    h.caps = { enabled: true, providers: [claudeConnected] };

    render(
      <SubscriptionLoginSection
        providerCode="claude"
        models={['claude-haiku-4-5', 'claude-opus-5', 'claude-sonnet-4-5']}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^Test$/i }));

    await waitFor(() =>
      expect(h.test).toHaveBeenCalledWith({ provider: 'anthropic', modelId: 'claude-opus-5' }),
    );
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('42ms'));
  });

  it('falls back to the subscription list when no catalogue model is callable', async () => {
    h.test.mockResolvedValue({ ok: true, latency_ms: 7 });
    h.caps = { enabled: true, providers: [claudeConnected] };

    render(<SubscriptionLoginSection providerCode="claude" models={['claude-haiku-4-5']} />);

    fireEvent.click(screen.getByRole('button', { name: /^Test$/i }));

    await waitFor(() =>
      expect(h.test).toHaveBeenCalledWith({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
    );
  });

  it('drops a picked model the catalogue no longer offers', async () => {
    h.test.mockResolvedValue({ ok: true, latency_ms: 7 });
    h.caps = { enabled: true, providers: [claudeConnected] };

    const { rerender } = render(
      <SubscriptionLoginSection providerCode="claude" models={['claude-sonnet-4-5', 'claude-opus-5']} />,
    );
    const modelTrigger = screen.getByRole('combobox');
    fireEvent.pointerDown(modelTrigger, { button: 0, buttons: 1, pointerType: 'mouse' });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole('option', { name: 'claude-opus-5' }));

    rerender(<SubscriptionLoginSection providerCode="claude" models={['claude-sonnet-4-5']} />);
    fireEvent.click(screen.getByRole('button', { name: /^Test$/i }));

    await waitFor(() =>
      expect(h.test).toHaveBeenCalledWith({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' }),
    );
  });

  it('warns about the Claude Code identity prompt for Anthropic only', () => {
    const { unmount } = render(<SubscriptionLoginSection providerCode="claude" />);
    expect(
      screen.getByText("Calls through a Claude subscription are sent with Claude Code's identity prompt prepended."),
    ).toBeInTheDocument();
    unmount();

    render(<SubscriptionLoginSection providerCode="openai" />);
    expect(screen.queryByText(/Claude Code's identity prompt/)).not.toBeInTheDocument();
  });

  it.each([
    ['invalid_state', /expired or was already used/],
    ['SOMETHING_UNKNOWN', /Could not connect the subscription/],
  ])('turns the server code %s into a readable toast', async (code, message) => {
    h.finish.mockRejectedValue(new Error(code));

    render(<SubscriptionLoginSection providerCode="claude" />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'code#state' } });
    fireEvent.click(screen.getByRole('button', { name: /^Finish$/i }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(message)));
  });

  it('shows a reconnect state when the subscription needs a new login', () => {
    h.caps = { enabled: true, providers: [{ ...claudeConnected, status: 'reauth_required' }] };
    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.getByText('Reconnect required')).toBeInTheDocument();
  });

  it('sends the browser to the provider instead of asking for a paste when the flow is a callback', async () => {
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { ...window.location, assign },
      writable: true,
    });
    h.caps = { enabled: true, providers: [openrouterNotConnected] };
    h.start.mockResolvedValue({
      authorize_url: 'https://openrouter.ai/auth?code_challenge=x',
      flow: 'pkce_callback',
    });

    render(<SubscriptionLoginSection providerCode="openrouter" />);

    // A callback flow has nothing to paste: the provider comes back to us.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenRouter/i }));

    await waitFor(() => expect(h.start).toHaveBeenCalledWith('openrouter'));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://openrouter.ai/auth?code_challenge=x'),
    );
  });

  it('keeps the paste box for a provider whose flow is a paste', () => {
    h.caps = { enabled: true, providers: [claudeNotConnected] };
    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(screen.getByText(/paste the code shown by Anthropic/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign in with OpenRouter/i })).not.toBeInTheDocument();
  });

  it('runs the device-code flow for Codex, opens verification tab synchronously, shows copyable code, and polls until connected', async () => {
    const popup = {
      opener: window as unknown,
      closed: false,
      location: { href: '' },
      close: vi.fn(),
    };
    const open = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    const writeText = navigator.clipboard
      ? vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      : vi.fn().mockResolvedValue(undefined);
    if (!navigator.clipboard) {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    }
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'openai',
          oauth_provider: 'openai-codex',
          name: 'OpenAI',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['gpt-5.4-codex'],
          flow: 'device_code',
          supports_paste_fallback: true,
        },
      ],
    };
    let resolveStart!: (value: unknown) => void;
    h.startDevice.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    h.pollDevice
      .mockResolvedValueOnce({ status: 'pending', interval_sec: 0.01 })
      .mockResolvedValueOnce({ status: 'connected', account_label: 'dev@example.com' });

    render(<SubscriptionLoginSection providerCode="openai" />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));

    // Blank tab must open synchronously inside the click gesture before startDevice resolves.
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(popup.opener).toBeNull();
    expect(popup.location.href).toBe('');

    resolveStart({
      attempt_id: 'dev-1',
      verification_uri: 'https://auth.openai.com/codex/device',
      user_code: 'ABCD-5678',
      interval_sec: 0.01,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });

    expect(await screen.findByTestId('device-user-code')).toHaveTextContent('ABCD-5678');
    expect(popup.location.href).toBe('https://auth.openai.com/codex/device');

    fireEvent.click(screen.getByRole('button', { name: /Copy code/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD-5678'));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Subscription connected'));
    open.mockRestore();
  });

  it('closes the pre-opened blank tab when start_device fails and keeps verification link for Z.ai when blocked', async () => {
    const popup = { opener: window as unknown, closed: false, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'zai',
          oauth_provider: 'zai-coding',
          name: 'Z.ai',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['glm-4.7'],
          flow: 'device_code',
          supports_paste_fallback: false,
        },
      ],
    };
    h.startDevice.mockRejectedValueOnce(new Error('device_start_failed'));

    render(<SubscriptionLoginSection providerCode="zai" />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Z\.ai/i }));

    await waitFor(() => expect(popup.close).toHaveBeenCalled());

    open.mockImplementation(() => null);
    h.startDevice.mockResolvedValueOnce({
      attempt_id: 'zai-1',
      verification_uri: 'https://zcode.z.ai/auth?flow=1',
      user_code: null,
      interval_sec: 5,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Z\.ai/i }));

    expect(await screen.findByText(/use the verification link below if it did not open/i)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /Open verification page/i });
    expect(link).toHaveAttribute('href', 'https://zcode.z.ai/auth?flow=1');
    open.mockRestore();
  });

  it('retries transient poll errors with backoff and stops on terminal codes', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'moonshot',
          oauth_provider: 'kimi-coding',
          name: 'Kimi Code',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['kimi-for-coding'],
          flow: 'device_code',
          supports_paste_fallback: false,
        },
      ],
    };
    h.startDevice.mockResolvedValue({
      attempt_id: 'kimi-1',
      verification_uri: 'https://auth.kimi.ai/device',
      user_code: 'KIMI-11',
      interval_sec: 0.01,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    h.pollDevice
      .mockRejectedValueOnce(new Error('AI_PROVIDER_AUTH_REQUEST_FAILED'))
      .mockRejectedValueOnce(new Error('exchange_failed'))
      .mockResolvedValueOnce({ status: 'connected', account_label: 'kimi-user' });

    render(<SubscriptionLoginSection providerCode="moonshot" />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Kimi Code/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Subscription connected'));
    expect(h.pollDevice).toHaveBeenCalledTimes(3);

    // Terminal code stops polling immediately without further retries.
    h.pollDevice.mockReset();
    h.pollDevice.mockRejectedValueOnce(new Error('invalid_state'));
    h.startDevice.mockResolvedValue({
      attempt_id: 'kimi-2',
      verification_uri: 'https://auth.kimi.ai/device',
      user_code: 'KIMI-22',
      interval_sec: 0.01,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with Kimi Code/i }));
    expect(await screen.findByText(/expired or was already used/i)).toBeInTheDocument();
    expect(h.pollDevice).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it('shows the ChatGPT settings hint on device_not_enabled and keeps paste fallback reachable', async () => {
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'openai',
          oauth_provider: 'openai-codex',
          name: 'OpenAI',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['gpt-5.4-codex'],
          flow: 'device_code',
          supports_paste_fallback: true,
        },
      ],
    };
    h.startDevice.mockRejectedValue(new Error('device_not_enabled'));

    render(<SubscriptionLoginSection providerCode="openai" />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));

    expect(await screen.findByText(/Enable device code sign-in in ChatGPT security settings/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Having trouble\? Paste redirect URL/i }));
    expect(screen.getByRole('button', { name: /Open login/i })).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });

  it('surfaces a non-blocking warning banner when live model listing failed', () => {
    h.caps = {
      enabled: true,
      providers: [
        {
          ...claudeConnected,
          models_error: 'HTTP 503',
        },
      ],
    };
    render(<SubscriptionLoginSection providerCode="claude" />);
    expect(screen.getByText(/Could not refresh live models.*HTTP 503/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Disconnect/i })).toBeInTheDocument();
  });

  it('calls cancelDevice and ignores an in-flight poll on Cancel, and prevents a late startDevice from reviving paste fallback', async () => {
    const popup = { opener: window as unknown, closed: false, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'openai',
          oauth_provider: 'openai-codex',
          name: 'OpenAI',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['gpt-5.4-codex'],
          flow: 'device_code',
          supports_paste_fallback: true,
        },
      ],
    };

    // 1. Cancel calls cancelDevice with attemptId and ignores an in-flight poll resolution.
    let resolvePoll!: (v: unknown) => void;
    h.startDevice.mockResolvedValueOnce({
      attempt_id: 'dev-cancel-1',
      verification_uri: 'https://auth.openai.com/codex/device',
      user_code: 'CANC-1',
      interval_sec: 0.01,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    h.pollDevice.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r; }));

    const { unmount } = render(<SubscriptionLoginSection providerCode="openai" />);
    fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
    await screen.findByTestId('device-user-code');
    await waitFor(() => expect(h.pollDevice).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    expect(h.cancelDevice).toHaveBeenCalledWith({ provider: 'openai-codex', attemptId: 'dev-cancel-1' });
    resolvePoll({ status: 'connected', account_label: 'late@example.com' });
    await Promise.resolve();
    expect(toast.success).not.toHaveBeenCalledWith('Subscription connected');

    // 2. Switching to paste fallback while startDevice is pending discards the late start.
    h.cancelDevice.mockClear();
    popup.location.href = '';
    popup.close.mockClear();
    let resolveLateStart!: (v: unknown) => void;
    h.startDevice.mockImplementationOnce(() => new Promise((r) => { resolveLateStart = r; }));
    fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
    fireEvent.click(screen.getByRole('button', { name: /Having trouble\? Paste redirect URL/i }));
    expect(screen.getByRole('textbox')).toBeInTheDocument();

    resolveLateStart({
      attempt_id: 'dev-late-2',
      verification_uri: 'https://auth.openai.com/codex/device',
      user_code: 'LATE-2',
      interval_sec: 5,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    await waitFor(() => expect(popup.close).toHaveBeenCalled());
    expect(h.cancelDevice).toHaveBeenCalledWith({ provider: 'openai-codex', attemptId: 'dev-late-2' });
    expect(screen.queryByTestId('device-user-code')).not.toBeInTheDocument();
    expect(popup.location.href).toBe('');

    unmount();
    open.mockRestore();
  });

  it('reports copy error instead of Copied when navigator.clipboard is unavailable', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const originalClipboard = navigator.clipboard;
    (navigator as { clipboard?: Clipboard }).clipboard = undefined;
    h.caps = {
      enabled: true,
      providers: [
        {
          provider_code: 'moonshot',
          oauth_provider: 'kimi-coding',
          name: 'Kimi Code',
          active: true,
          status: 'not_connected',
          account_label: null,
          expires_at: null,
          models: ['kimi-for-coding'],
          flow: 'device_code',
          supports_paste_fallback: false,
        },
      ],
    };
    h.startDevice.mockResolvedValueOnce({
      attempt_id: 'kimi-copy-1',
      verification_uri: 'https://auth.kimi.ai/device',
      user_code: 'COPY-1',
      interval_sec: 5,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });

    try {
      render(<SubscriptionLoginSection providerCode="moonshot" />);
      fireEvent.click(screen.getByRole('button', { name: /Sign in with Kimi Code/i }));
      await screen.findByTestId('device-user-code');

      fireEvent.click(screen.getByRole('button', { name: /Copy code/i }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not copy code automatically'));
      expect(screen.queryByRole('button', { name: /^Copied$/i })).not.toBeInTheDocument();
    } finally {
      (navigator as { clipboard?: Clipboard }).clipboard = originalClipboard;
      open.mockRestore();
    }
  });

  it('Issue #567: preserves provider polling intervals > 30s after transient errors and avoids cancelling without attemptId', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      h.caps = {
        enabled: true,
        providers: [
          {
            provider_code: 'openai',
            oauth_provider: 'openai-codex',
            name: 'OpenAI',
            active: true,
            status: 'not_connected',
            account_label: null,
            expires_at: null,
            models: ['gpt-5.4-codex'],
            flow: 'device_code',
            supports_paste_fallback: true,
          },
        ],
      };

      // Switching to paste fallback before a device session exists must not call cancelDevice without an attemptId.
      render(<SubscriptionLoginSection providerCode="openai" />);
      fireEvent.click(screen.getByRole('button', { name: /Having trouble\? Paste redirect URL/i }));
      expect(h.cancelDevice).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /Back to device-code sign-in/i }));

      const baseNow = new Date('2026-12-01T00:00:00.000Z').getTime();
      vi.setSystemTime(baseNow);
      h.startDevice.mockResolvedValueOnce({
        attempt_id: 'dev-slow-45',
        verification_uri: 'https://auth.openai.com/codex/device',
        user_code: 'SLOW-45',
        interval_sec: 45,
        expires_at: new Date(baseNow + 200_000).toISOString(),
      });
      h.pollDevice
        .mockRejectedValueOnce(new Error('AI_PROVIDER_AUTH_REQUEST_FAILED'))
        .mockResolvedValueOnce({ status: 'connected', account_label: 'slow@example.com' });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('device-user-code')).toBeInTheDocument();

      // First poll runs at 45s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(1);

      // After transient error, browser must NOT retry at 30s — it waits >= interval_sec (45s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(44_999);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(35_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(2);
      expect(toast.success).toHaveBeenCalledWith('Subscription connected');
    } finally {
      vi.useRealTimers();
      open.mockRestore();
    }
  });

  it('Issue #567 round 2: tolerates skewed browser clock via expires_in_sec and lets legacy servers without expires_in_sec poll', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      h.caps = {
        enabled: true,
        providers: [
          {
            provider_code: 'openai',
            oauth_provider: 'openai-codex',
            name: 'OpenAI',
            active: true,
            status: 'not_connected',
            account_label: null,
            expires_at: null,
            models: ['gpt-5.4-codex'],
            flow: 'device_code',
            supports_paste_fallback: true,
          },
        ],
      };

      // Browser clock is 1 hour ahead of server UTC, so server expires_at looks 45m in the past.
      const serverNow = new Date('2026-12-01T00:00:00.000Z').getTime();
      const skewedBrowserNow = serverNow + 60 * 60 * 1000;
      vi.setSystemTime(skewedBrowserNow);

      // 1. With expires_in_sec: uses relative lifetime anchored to browser clock and completes polling.
      h.startDevice.mockResolvedValueOnce({
        attempt_id: 'dev-skew-1',
        verification_uri: 'https://auth.openai.com/codex/device',
        user_code: 'SKEW-1',
        interval_sec: 5,
        expires_at: new Date(serverNow + 15 * 60 * 1000).toISOString(),
        expires_in_sec: 900,
      });
      h.pollDevice.mockResolvedValueOnce({ status: 'connected', account_label: 'skew@example.com' });

      const { unmount } = render(<SubscriptionLoginSection providerCode="openai" />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('device-user-code')).toBeInTheDocument();
      expect(screen.queryByText(/code expired/i)).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Subscription connected');
      unmount();

      // 2. Without expires_in_sec (legacy edge deploy): still schedules poll instead of preflight-expiring.
      h.pollDevice.mockReset();
      h.startDevice.mockResolvedValueOnce({
        attempt_id: 'dev-skew-legacy',
        verification_uri: 'https://auth.openai.com/codex/device',
        user_code: 'SKEW-2',
        interval_sec: 5,
        expires_at: new Date(serverNow + 15 * 60 * 1000).toISOString(),
      });
      h.pollDevice.mockResolvedValueOnce({ status: 'connected', account_label: 'legacy@example.com' });

      const view2 = render(<SubscriptionLoginSection providerCode="openai" />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('device-user-code')).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(1);
      view2.unmount();

      // 3. When relative expires_in_sec <= interval_sec, marks expired locally before polling.
      h.pollDevice.mockReset();
      h.startDevice.mockResolvedValueOnce({
        attempt_id: 'dev-short-ttl',
        verification_uri: 'https://auth.openai.com/codex/device',
        user_code: 'SHORT-1',
        interval_sec: 5,
        expires_at: new Date(serverNow + 3_000).toISOString(),
        expires_in_sec: 3,
      });

      render(<SubscriptionLoginSection providerCode="openai" />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText(/code expired/i)).toBeInTheDocument();
      expect(h.pollDevice).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      open.mockRestore();
    }
  });

  it('Issue #567 round 3: anchors expires_in_sec to response receipt after slow startDevice', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      h.caps = {
        enabled: true,
        providers: [
          {
            provider_code: 'openai',
            oauth_provider: 'openai-codex',
            name: 'OpenAI',
            active: true,
            status: 'not_connected',
            account_label: null,
            expires_at: null,
            models: ['gpt-5.4-codex'],
            flow: 'device_code',
            supports_paste_fallback: true,
          },
        ],
      };

      const baseNow = new Date('2026-12-01T00:00:00.000Z').getTime();
      vi.setSystemTime(baseNow);
      let resolveStart!: (value: unknown) => void;
      h.startDevice.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      );
      h.pollDevice.mockResolvedValueOnce({ status: 'connected', account_label: 'slow-start@example.com' });

      render(<SubscriptionLoginSection providerCode="openai" />);
      fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));

      // Simulate a 4s startDevice network round-trip; remaining lifetime at receipt is 7s (> 5s interval).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
        resolveStart({
          attempt_id: 'dev-slow-start',
          verification_uri: 'https://auth.openai.com/codex/device',
          user_code: 'WAIT-4S',
          interval_sec: 5,
          expires_at: new Date(baseNow + 11_000).toISOString(),
          expires_in_sec: 7,
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getByTestId('device-user-code')).toBeInTheDocument();
      expect(screen.queryByText(/code expired/i)).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith('Subscription connected');
    } finally {
      vi.useRealTimers();
      open.mockRestore();
    }
  });

  it('Issue #567 round 3: bounds legacy sessions without expires_in_sec on persistent retryable failures', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      h.caps = {
        enabled: true,
        providers: [
          {
            provider_code: 'openai',
            oauth_provider: 'openai-codex',
            name: 'OpenAI',
            active: true,
            status: 'not_connected',
            account_label: null,
            expires_at: null,
            models: ['gpt-5.4-codex'],
            flow: 'device_code',
            supports_paste_fallback: true,
          },
        ],
      };

      const baseNow = new Date('2026-12-01T00:00:00.000Z').getTime();
      vi.setSystemTime(baseNow);
      h.startDevice.mockResolvedValueOnce({
        attempt_id: 'dev-legacy-cap',
        verification_uri: 'https://auth.openai.com/codex/device',
        user_code: 'CAP-15M',
        interval_sec: 5,
        expires_at: new Date(baseNow + 15 * 60 * 1000).toISOString(),
      });
      h.pollDevice.mockRejectedValue(new Error('AI_PROVIDER_AUTH_REQUEST_FAILED'));

      render(<SubscriptionLoginSection providerCode="openai" />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Sign in with OpenAI/i }));
        await vi.advanceTimersByTimeAsync(0);
      });

      // Advance past the 15-minute conservative cap across persistent transient failures.
      for (let i = 0; i < 30; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(35_000);
        });
      }

      expect(screen.getByText(/code expired before confirmation/i)).toBeInTheDocument();
      const pollsAtExpiry = h.pollDevice.mock.calls.length;
      expect(pollsAtExpiry).toBeGreaterThan(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(h.pollDevice).toHaveBeenCalledTimes(pollsAtExpiry);
    } finally {
      vi.useRealTimers();
      open.mockRestore();
    }
  });
});
