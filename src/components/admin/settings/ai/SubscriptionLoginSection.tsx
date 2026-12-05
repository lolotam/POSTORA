import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { AlertTriangle, Check, Copy, ExternalLink, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  useAiProviderAuthCapabilities,
  useCancelDeviceAiOAuth,
  useDisconnectAiOAuth,
  useFinishAiOAuth,
  usePollAiOAuth,
  useStartAiOAuth,
  useStartDeviceAiOAuth,
  useTestAiOAuth,
  type OAuthProviderId,
} from '@/hooks/ai-config/useAiProviderAuth';

export type SubscriptionProviderCode =
  | 'claude'
  | 'openai'
  | 'openrouter'
  | 'moonshot'
  | 'minimax'
  | 'zai';

const OAUTH_PROVIDER_FOR_CODE: Record<SubscriptionProviderCode, OAuthProviderId> = {
  claude: 'anthropic',
  openai: 'openai-codex',
  openrouter: 'openrouter',
  moonshot: 'kimi-coding',
  minimax: 'minimax-code',
  zai: 'zai-coding',
};

const PROVIDER_DESCRIPTIONS: Record<SubscriptionProviderCode, string> = {
  claude: 'Use a Claude Pro/Max subscription instead of an API key.',
  openai: 'Sign in with your ChatGPT Plus/Pro account instead of an API key.',
  openrouter: 'Sign in with your OpenRouter account instead of an API key.',
  moonshot: 'Sign in with your Kimi Code subscription instead of an API key.',
  minimax: 'Sign in with your MiniMax Coding Plan account instead of an API key.',
  zai: 'Sign in with your Z.ai Coding Plan account instead of an API key.',
};

// The edge function answers with stable codes; the admin reads sentences.
const ERROR_MESSAGES: Record<string, string> = {
  invalid_state: 'This login session expired or was already used. Start the login again.',
  invalid_code: 'The pasted value has no login code. Copy the full code or redirect address from the new tab.',
  exchange_failed: 'The provider refused the login exchange. Start the login again.',
  device_not_enabled:
    'Device-code sign-in is disabled for this ChatGPT account. Enable device code sign-in in ChatGPT security settings, or use the paste redirect fallback below.',
  device_start_failed: 'Could not start device-code sign-in with the provider. Try again.',
  poll_too_fast: 'Polling too quickly; waiting for the provider interval.',
  device_denied: 'Sign-in was denied or cancelled at the provider.',
  device_expired: 'The sign-in code expired before confirmation. Start again.',
  oauth_disabled: 'Subscription login is switched off.',
  not_connected: 'This subscription is not connected.',
  reauth_required: 'The subscription needs a new login.',
  refresh_failed: 'The provider did not renew the login. Try again in a minute.',
  AI_PROVIDER_AUTH_INVALID_RESPONSE:
    'The server answered in a shape this page does not understand (AI_PROVIDER_AUTH_INVALID_RESPONSE). Reload the page; if it stays, the web app and the edge function are out of step.',
};

function describeError(error: unknown, fallback: string): string {
  const code = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return ERROR_MESSAGES[code] ?? fallback;
}

const TERMINAL_POLL_ERRORS = new Set([
  'invalid_state',
  'denied',
  'device_denied',
  'expired',
  'device_expired',
  'device_not_enabled',
  'oauth_disabled',
  'oauth_unsupported_provider',
  'not_admin',
]);

interface DeviceSessionState {
  attemptId: string;
  verificationUri: string;
  userCode: string | null;
  intervalSec: number;
  expiresAtMs: number | null;
  consecutiveErrors: number;
  status: 'polling' | 'expired' | 'denied' | 'error';
  message?: string;
}

const MAX_RETRY_BACKOFF_SEC = 30;

function nextDevicePollDelaySec(intervalSec: number, consecutiveErrors: number): number {
  if (consecutiveErrors <= 0) return intervalSec;
  const extraBackoffSec = Math.min(
    MAX_RETRY_BACKOFF_SEC,
    intervalSec * (2 ** Math.min(consecutiveErrors, 4) - 1),
  );
  return intervalSec + extraBackoffSec;
}

function nextPollStateAfterError(
  prev: DeviceSessionState,
  err: unknown,
  nowMs: number,
): DeviceSessionState {
  const code = err instanceof Error ? err.message : '';
  if (TERMINAL_POLL_ERRORS.has(code)) {
    const status =
      code === 'denied' || code === 'device_denied'
        ? 'denied'
        : code === 'expired' || code === 'device_expired'
          ? 'expired'
          : 'error';
    return { ...prev, status, message: describeError(err, 'Device sign-in could not be completed.') };
  }
  const nextIntervalSec = code === 'poll_too_fast' ? prev.intervalSec + 1 : prev.intervalSec;
  const nextConsecutiveErrors = code === 'poll_too_fast' ? 0 : prev.consecutiveErrors + 1;
  if (
    prev.expiresAtMs !== null &&
    (nowMs >= prev.expiresAtMs || nowMs + nextIntervalSec * 1000 >= prev.expiresAtMs)
  ) {
    return { ...prev, status: 'expired', message: ERROR_MESSAGES.device_expired };
  }
  // Transient network / 5xx / exchange_failed errors retry with backoff until expiry.
  return { ...prev, intervalSec: nextIntervalSec, consecutiveErrors: nextConsecutiveErrors };
}

/**
 * Subscription login for one provider.
 *
 * The credentials never reach the browser: the edge function keeps them in
 * Vault and answers with a status, an account label and a live model list.
 *
 * `models` is the provider's catalogue (the ai_models rows the provider dialog
 * lists right next to this section). The picker offers the catalogue rows the
 * subscription can call, in catalogue order, and falls back to the
 * subscription's own model list when none of them is callable.
 */
export function SubscriptionLoginSection({
  providerCode,
  models,
}: {
  providerCode: SubscriptionProviderCode;
  models?: string[];
}) {
  const { data: capabilities, error: capabilitiesError } = useAiProviderAuthCapabilities();
  const startLogin = useStartAiOAuth();
  const finishLogin = useFinishAiOAuth();
  const startDevice = useStartDeviceAiOAuth();
  const pollDevice = usePollAiOAuth();
  const cancelDevice = useCancelDeviceAiOAuth();
  const disconnect = useDisconnectAiOAuth();
  const testConnection = useTestAiOAuth();

  const [pasted, setPasted] = useState('');
  const [testModel, setTestModel] = useState('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [deviceSession, setDeviceSession] = useState<DeviceSessionState | null>(null);
  const [deviceStartHint, setDeviceStartHint] = useState<string | null>(null);
  const [usePasteFallback, setUsePasteFallback] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const pollMutateRef = useRef(pollDevice.mutateAsync);
  pollMutateRef.current = pollDevice.mutateAsync;
  const cancelMutateRef = useRef(cancelDevice.mutateAsync);
  cancelMutateRef.current = cancelDevice.mutateAsync;
  const flowEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flowEpochRef.current += 1;
    };
  }, []);

  const oauthProvider = OAUTH_PROVIDER_FOR_CODE[providerCode];
  const capability = capabilities?.providers.find((p) => p.oauth_provider === oauthProvider);
  const connected = capability?.status === 'connected';
  const needsReconnect = capability?.status === 'reauth_required';
  const hasStoredLogin = connected || needsReconnect;
  const enabled = capabilities?.enabled === true;
  const unknownFlow = capability?.flow === 'unknown';
  const usesCallbackFlow = capability?.flow === 'pkce_callback';
  const usesDeviceFlow = capability?.flow === 'device_code' && !usePasteFallback;

  useEffect(() => {
    if (!deviceSession || deviceSession.status !== 'polling') return;
    let cancelled = false;
    const effectEpoch = flowEpochRef.current;
    const attemptId = deviceSession.attemptId;
    const remainingSec = deviceSession.expiresAtMs !== null
      ? (deviceSession.expiresAtMs - Date.now()) / 1000
      : null;
    if (remainingSec !== null && remainingSec <= deviceSession.intervalSec) {
      setDeviceSession((prev) =>
        prev && prev.attemptId === attemptId && prev.status === 'polling'
          ? { ...prev, status: 'expired', message: ERROR_MESSAGES.device_expired }
          : prev,
      );
      return;
    }
    const rawDelaySec = nextDevicePollDelaySec(deviceSession.intervalSec, deviceSession.consecutiveErrors);
    const delaySec = remainingSec !== null && rawDelaySec >= remainingSec
      ? Math.max(deviceSession.intervalSec, remainingSec - 0.5)
      : rawDelaySec;
    const timer = window.setTimeout(async () => {
      try {
        const result = await pollMutateRef.current({
          provider: oauthProvider,
          attemptId,
        });
        if (cancelled || !mountedRef.current || flowEpochRef.current !== effectEpoch) return;
        if (result.status === 'connected') {
          setDeviceSession((prev) => (prev && prev.attemptId === attemptId ? null : prev));
          toast.success('Subscription connected');
        } else if (result.status === 'expired' || result.status === 'denied') {
          setDeviceSession((prev) =>
            prev && prev.attemptId === attemptId
              ? { ...prev, status: result.status, message: result.message }
              : prev,
          );
        } else {
          setDeviceSession((prev) =>
            prev && prev.attemptId === attemptId
              ? { ...prev, intervalSec: result.interval_sec, consecutiveErrors: 0 }
              : prev,
          );
        }
      } catch (err) {
        if (cancelled || !mountedRef.current || flowEpochRef.current !== effectEpoch) return;
        const nowMs = Date.now();
        setDeviceSession((prev) =>
          prev && prev.attemptId === attemptId ? nextPollStateAfterError(prev, err, nowMs) : prev,
        );
      }
    }, delaySec * 1000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [deviceSession, oauthProvider]);

  // With the flag off the subscription pathway is closed, but a stored login
  // must stay visible so the admin can still delete it. A provider the edge
  // function does not offer yet (an older deploy) has no sign-in to show.
  // A failed first read is shown, not hidden: an empty section would look like
  // the login is simply unavailable. A failed background refetch keeps the
  // cached capabilities, so a stored login stays visible and removable.
  if (capabilitiesError && !capabilities) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="h-4 w-4" />
        <AlertDescription>{describeError(capabilitiesError, 'Could not load the subscription logins.')}</AlertDescription>
      </Alert>
    );
  }
  if (!capabilities || !capability || (!enabled && !hasStoredLogin)) return null;

  // The subscription can only call the models its own registry names; any
  // other id is refused before the provider is asked. The catalogue keeps its
  // order, but a row the subscription cannot call is left out, and the
  // subscription's list stands in when no catalogue row is callable.
  const subscriptionModels = capability.models ?? [];
  const callableCatalogue = (models ?? []).filter((id) => subscriptionModels.includes(id));
  const testModels = callableCatalogue.length > 0 ? callableCatalogue : subscriptionModels;
  // A remembered pick that the list no longer offers falls back to the first.
  const effectiveTestModel = testModels.includes(testModel) ? testModel : testModels[0] ?? '';

  // The URL is shown as a link the admin clicks: a window.open after an await
  // runs outside the click gesture and popup blockers drop it silently.
  const handleStartLogin = async () => {
    try {
      const { authorize_url } = await startLogin.mutateAsync(oauthProvider);
      setAuthorizeUrl(authorize_url);
    } catch (error) {
      toast.error(describeError(error, 'Could not start the login'));
    }
  };

  // A callback flow leaves this page: the provider sends the browser to our
  // own route, which finishes the login on its own.
  const handleStartCallbackLogin = async () => {
    try {
      const { authorize_url } = await startLogin.mutateAsync(oauthProvider);
      window.location.assign(authorize_url);
    } catch (error) {
      toast.error(describeError(error, 'Could not start the login'));
    }
  };

  const cancelPendingSession = (attemptId?: string) => {
    flowEpochRef.current += 1;
    setDeviceSession(null);
    if (attemptId) {
      cancelMutateRef.current({ provider: oauthProvider, attemptId }).catch(() => {});
    }
  };

  const handleStartDeviceLogin = async () => {
    const startEpoch = ++flowEpochRef.current;
    setDeviceStartHint(null);
    setCopiedCode(false);
    // Open a blank window synchronously inside the click gesture so popup
    // blockers do not drop it after the async start call; keep the visible link
    // as fallback when blocked.
    let popup: Window | null = null;
    try {
      popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
    } catch {
      popup = null;
    }
    try {
      const startedAtClientMs = Date.now();
      const started = await startDevice.mutateAsync(oauthProvider);
      if (!mountedRef.current || flowEpochRef.current !== startEpoch) {
        if (popup && !popup.closed) {
          try {
            popup.close();
          } catch {
            // Ignore already-closed window errors.
          }
        }
        cancelMutateRef.current({ provider: oauthProvider, attemptId: started.attempt_id }).catch(() => {});
        return;
      }
      // Compute the local deadline from the server-provided relative lifetime
      // anchored to the browser clock so browser clock skew never expires a
      // valid session before polling; fall back to server-authoritative expiry
      // when expires_in_sec is absent.
      const remainingSec = typeof started.expires_in_sec === 'number' && Number.isFinite(started.expires_in_sec)
        ? started.expires_in_sec
        : null;
      setDeviceSession({
        attemptId: started.attempt_id,
        verificationUri: started.verification_uri,
        userCode: started.user_code,
        intervalSec: started.interval_sec,
        expiresAtMs: remainingSec !== null ? startedAtClientMs + remainingSec * 1000 : null,
        consecutiveErrors: 0,
        status: 'polling',
      });
      if (popup && !popup.closed) {
        try {
          popup.location.href = started.verification_uri;
        } catch {
          // The visible verification link below remains as fallback.
        }
      }
    } catch (error) {
      if (popup && !popup.closed) {
        try {
          popup.close();
        } catch {
          // Ignore already-closed window errors.
        }
      }
      if (!mountedRef.current || flowEpochRef.current !== startEpoch) return;
      const code = error instanceof Error ? error.message : '';
      if (code === 'device_not_enabled') {
        setDeviceStartHint(ERROR_MESSAGES.device_not_enabled);
      } else {
        toast.error(describeError(error, 'Could not start device login'));
      }
    }
  };

  const handleCopyCode = async () => {
    if (!deviceSession?.userCode) return;
    const writeText = navigator.clipboard?.writeText;
    if (typeof writeText !== 'function') {
      toast.error('Could not copy code automatically');
      return;
    }
    try {
      await writeText.call(navigator.clipboard, deviceSession.userCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      toast.error('Could not copy code automatically');
    }
  };

  const handleFinishLogin = async () => {
    if (!pasted.trim()) return;
    try {
      await finishLogin.mutateAsync({ provider: oauthProvider, pasted: pasted.trim() });
      setPasted('');
      setAuthorizeUrl(null);
      setUsePasteFallback(false);
      toast.success('Subscription connected');
    } catch (error) {
      // The login state is single use: a failed finish has spent it, so the
      // link is dropped and the admin starts a new login.
      setAuthorizeUrl(null);
      toast.error(describeError(error, 'Could not connect the subscription'));
    }
  };

  const handleDisconnect = async () => {
    setConfirmDisconnect(false);
    flowEpochRef.current += 1;
    setDeviceSession(null);
    try {
      await disconnect.mutateAsync(oauthProvider);
      toast.success('Subscription disconnected');
    } catch (error) {
      toast.error(describeError(error, 'Could not disconnect the subscription'));
    }
  };

  const handleTest = async () => {
    if (!effectiveTestModel) return;
    try {
      const result = await testConnection.mutateAsync({ provider: oauthProvider, modelId: effectiveTestModel });
      if (result.ok) toast.success(`Subscription answered in ${result.latency_ms}ms`);
      else toast.error(describeError(result.error, result.error || 'The subscription did not answer'));
    } catch (error) {
      toast.error(describeError(error, 'The test failed'));
    }
  };

  return (
    <div className="space-y-2 p-3 rounded-lg border border-border bg-muted/30">
      {capabilitiesError && (
        <p className="text-xs text-destructive">
          The latest status could not be loaded, so what is shown may be out of date. Reload the page to check.
        </p>
      )}
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium">Subscription login (Auth)</span>
        {connected ? (
          <Badge variant="outline" className="text-[10px] text-primary border-primary/30">Connected</Badge>
        ) : needsReconnect ? (
          <Badge variant="outline" className="text-[10px] text-destructive border-destructive/30">Reconnect required</Badge>
        ) : (
          <Badge variant="outline" className="text-[10px]">Not connected</Badge>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {connected && capability.account_label
          ? `Connected as ${capability.account_label}${capability.expires_at ? `, expires ${capability.expires_at}` : ''}`
          : connected
            ? `Connected${capability.expires_at ? `, expires ${capability.expires_at}` : ''}`
            : needsReconnect
              ? 'The stored subscription was rejected. Connect it again.'
              : PROVIDER_DESCRIPTIONS[providerCode]}
      </p>

      {!enabled && (
        <p className="text-xs text-muted-foreground">
          Subscription login is switched off. The stored login is unused until it is switched back on.
        </p>
      )}

      {providerCode === 'claude' && (
        <Alert>
          <AlertTriangle className="h-4 w-4 !text-warning" />
          <AlertDescription className="text-xs">
            Calls through a Claude subscription are sent with Claude Code&apos;s identity prompt prepended.
          </AlertDescription>
        </Alert>
      )}

      {capability.models_error && (
        <Alert>
          <AlertTriangle className="h-4 w-4 !text-warning" />
          <AlertDescription className="text-xs">
            Could not refresh live models (keeping last synced list): {capability.models_error}
          </AlertDescription>
        </Alert>
      )}

      {enabled && !connected && usesCallbackFlow && (
        <>
          <Button
            size="sm"
            variant="outline"
            className="w-full h-7 text-xs"
            onClick={handleStartCallbackLogin}
            disabled={startLogin.isPending}
          >
            {startLogin.isPending ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
            Sign in with {capability.name ?? 'the provider'}
          </Button>
          <p className="text-xs text-muted-foreground">
            Your browser opens the provider&apos;s consent page and comes back here when it is done.
          </p>
        </>
      )}

      {enabled && !connected && !usesCallbackFlow && usesDeviceFlow && (
        <div className="space-y-2">
          {deviceStartHint && (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertDescription className="text-xs">{deviceStartHint}</AlertDescription>
            </Alert>
          )}

          {!deviceSession && (
            <Button
              size="sm"
              variant="outline"
              className="w-full h-7 text-xs"
              onClick={handleStartDeviceLogin}
              disabled={startDevice.isPending}
            >
              {startDevice.isPending ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
              Sign in with {capability.name ?? providerCode}
            </Button>
          )}

          {deviceSession && deviceSession.status === 'polling' && (
            <div className="space-y-2 rounded-md border border-border bg-background p-2.5">
              {deviceSession.userCode ? (
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-[11px] text-muted-foreground">Enter this code after opening the verification page:</p>
                    <p className="text-base font-mono font-semibold tracking-wider select-all" data-testid="device-user-code">
                      {deviceSession.userCode}
                    </p>
                  </div>
                  <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={handleCopyCode}>
                    {copiedCode ? <Check className="w-3 h-3 me-1" /> : <Copy className="w-3 h-3 me-1" />}
                    {copiedCode ? 'Copied' : 'Copy code'}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Approve the sign-in request in the opened browser tab, or use the verification link below if it did not open.
                </p>
              )}

              <div className="flex items-center justify-between gap-2 text-xs">
                <a
                  href={deviceSession.verificationUri}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center text-primary underline underline-offset-2"
                >
                  <ExternalLink className="w-3 h-3 me-1" />
                  Open verification page
                </a>
                <span className="inline-flex items-center gap-1 text-muted-foreground">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Waiting for confirmation…
                </span>
              </div>

              <Button
                size="sm"
                variant="ghost"
                className="w-full h-6 text-[11px]"
                onClick={() => cancelPendingSession(deviceSession.attemptId)}
              >
                Cancel
              </Button>
            </div>
          )}

          {deviceSession && deviceSession.status !== 'polling' && (
            <div className="space-y-2">
              <Alert variant="destructive">
                <AlertTriangle className="h-4 w-4" />
                <AlertDescription className="text-xs">
                  {deviceSession.message ?? 'Device sign-in did not complete.'}
                </AlertDescription>
              </Alert>
              <Button
                size="sm"
                variant="outline"
                className="w-full h-7 text-xs"
                onClick={handleStartDeviceLogin}
                disabled={startDevice.isPending}
              >
                {startDevice.isPending ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
                Try again
              </Button>
            </div>
          )}

          {capability.supports_paste_fallback && (
            <button
              type="button"
              className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                cancelPendingSession(deviceSession?.attemptId);
                setUsePasteFallback(true);
              }}
            >
              Having trouble? Paste redirect URL
            </button>
          )}
        </div>
      )}

      {enabled && !connected && unknownFlow && (
        <p className="text-xs text-muted-foreground">
          Sign-in for this provider requires reloading the page to match the latest server flow.
        </p>
      )}

      {enabled && !connected && !unknownFlow && !usesCallbackFlow && !usesDeviceFlow && (
        <>
          {authorizeUrl ? (
            <Button asChild size="sm" variant="outline" className="w-full h-7 text-xs">
              <a href={authorizeUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="w-3 h-3 me-1" />
                Open the provider&apos;s login page
              </a>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="w-full h-7 text-xs"
              onClick={handleStartLogin}
              disabled={startLogin.isPending}
            >
              {startLogin.isPending ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
              Open login
            </Button>
          )}
          <p className="text-xs text-muted-foreground">
            {providerCode === 'claude'
              ? 'Approve in Anthropic, then paste the code shown by Anthropic below.'
              : 'After approving, your browser opens a localhost page that does not load. Copy the full address from the address bar and paste it here.'}
          </p>
          <Textarea
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            placeholder={
              providerCode === 'claude'
                ? 'Paste the code shown by Anthropic...'
                : 'Paste the address you were redirected to...'
            }
            className="text-xs min-h-[60px]"
            maxLength={4096}
          />
          <Button
            size="sm"
            className="w-full h-7 text-xs"
            onClick={handleFinishLogin}
            disabled={!pasted.trim() || finishLogin.isPending}
          >
            {finishLogin.isPending ? <Loader2 className="w-3 h-3 animate-spin me-1" /> : null}
            Finish
          </Button>
          {capability.flow === 'device_code' && (
            <button
              type="button"
              className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
              onClick={() => {
                setAuthorizeUrl(null);
                setUsePasteFallback(false);
              }}
            >
              Back to device-code sign-in
            </button>
          )}
        </>
      )}

      {enabled && connected && (
        <div className="flex gap-2">
          <Select value={effectiveTestModel} onValueChange={setTestModel} disabled={testConnection.isPending}>
            <SelectTrigger className="w-full text-xs h-7">
              <SelectValue placeholder="Model..." />
            </SelectTrigger>
            <SelectContent>
              {testModels.map((id) => (
                <SelectItem key={id} value={id}>
                  <span className="text-xs">{id}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-[10px]"
            onClick={handleTest}
            disabled={!effectiveTestModel || testConnection.isPending}
          >
            {testConnection.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
            Test
          </Button>
        </div>
      )}

      {hasStoredLogin && (
        <Button size="sm" variant="outline" className="w-full h-7 text-xs" onClick={() => setConfirmDisconnect(true)}>
          Disconnect
        </Button>
      )}

      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect this subscription?</AlertDialogTitle>
            <AlertDialogDescription>
              The stored credentials are deleted. Tiers that use this subscription fall back to the next tier.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleDisconnect}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
