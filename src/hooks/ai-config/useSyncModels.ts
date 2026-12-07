import { CHAT_LIST_POLICY_QUERY_KEY } from '@/features/ai-providers/infrastructure/chatListGateway';
import { aiProviderAuthGateway, type AiOAuthCapabilities, type OAuthProviderId } from '@/features/ai-providers/infrastructure/aiProviderAuthGateway';
import { higgsfieldGateway } from '@/features/ai-providers/infrastructure/higgsfieldGateway';
import { AI_PROVIDER_AUTH_QUERY_KEY, useAiProviderAuthCapabilities } from '@/hooks/ai-config/useAiProviderAuth';
import { AI_PROVIDER_HEALTH_QUERY_KEY } from '@/hooks/ai-config/queryKeys';
import { useAIConfiguration, type AIProvider } from '@/hooks/useAIConfiguration';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { supabase } from '@/integrations/supabase/client';

export const SYNCABLE_PROVIDER_CODES = [
  'vercel', 'openrouter', 'deepseek', 'claude', 'gemini', 'openai', 'zai', 'minimax', 'xai', 'atlascloud',
] as const;

export interface SyncReport {
  added: number; updated: number; deactivated: number;
  kept_in_use: string[]; skipped_by_type: Record<string, number>; synced_at: string;
  dry_run: boolean;
}

/**
 * Runs `syncOne` for every code strictly one after another (never in parallel — the
 * backend does one provider's fetch/mapper/planner sequence per call). A single
 * provider's failure is caught and recorded so the loop keeps going for the rest.
 */
export async function syncAllProviders(
  codes: readonly string[],
  syncOne: (code: string) => Promise<SyncReport>,
): Promise<Array<{ code: string; report?: SyncReport; error?: string }>> {
  const results: Array<{ code: string; report?: SyncReport; error?: string }> = [];
  for (const code of codes) {
    try {
      const report = await syncOne(code);
      results.push({ code, report });
    } catch (e) {
      results.push({ code, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return results;
}


/** What a sync target is: an API-key catalogue, a subscription catalogue, or Higgsfield. */
export type SyncAllKind = 'api_key' | 'oauth' | 'higgsfield';

export interface SyncAllTarget {
  /** The provider code the admin knows the provider by. */
  code: string;
  kind: SyncAllKind;
  /** The pi-ai provider id of a subscription (anthropic, openai-codex, ...). */
  oauthProvider?: string;
  /**
   * Why this target is not synced at all, when the caller already knows. The
   * target still appears in the results so the admin reads why it was left
   * alone instead of wondering where it went.
   */
  skip?: 'inactive';
}

export interface SyncAllResult {
  code: string;
  kind: SyncAllKind;
  /**
   * The row's label: the provider and the credential kind it syncs through, so
   * an API key and a subscription for one provider never look like one row.
   */
  label: string;
  status: 'ok' | 'skipped' | 'error';
  message?: string;
  /** A read problem the sync absorbed: the catalogue was written anyway. */
  warning?: string;
}

/** The copy the result rows are labelled with. */
interface SyncMessages {
  apiKey: string;
  oauth: string;
  higgsfield: string;
  inactive: string;
  notConnected: string;
  noApiKey: string;
  higgsfieldNotConnected: string;
}

/**
 * Whether a provider carries an API key. A failed read is unknown, not "no key":
 * an unknown answer never skips a target that might well be configured.
 */
async function apiKeyPresent(code: string): Promise<boolean | null> {
  try {
    const { data, error } = await supabase.functions.invoke('ai-config', {
      body: { action: 'check-service-key', provider_code: code },
    });
    if (error) return null;
    return typeof data?.has_key === 'boolean' ? data.has_key : null;
  } catch {
    return null;
  }
}

/**
 * Why a target is not synced at all.
 *
 * A provider the admin switched off and a subscription that is not connected
 * are skipped, not failed: nothing went wrong, there is simply nothing to
 * sync. The admin sees the reason next to the row.
 */
function skipReason(
  target: SyncAllTarget,
  capabilities: AiOAuthCapabilities | undefined,
  providers: AIProvider[] | undefined,
  messages: SyncMessages,
): string | null {
  if (target.skip === 'inactive') return messages.inactive;
  if (target.kind === 'api_key') {
    const provider = providers?.find(p => p.provider_code === target.code);
    if (provider && !provider.is_active) return messages.inactive;
    return null;
  }
  if (target.kind === 'oauth') {
    const provider = capabilities?.providers.find(p => p.oauth_provider === target.oauthProvider);
    if (!provider) return null;
    if (!provider.active) return messages.inactive;
    if (provider.status !== 'connected') return messages.notConnected;
    return null;
  }
  // The Higgsfield catalogue comes from the platform connection, so a
  // provider row the admin switched off has nothing behind it either.
  const provider = providers?.find(p => p.provider_code === 'higgsfield');
  if (provider && !provider.is_active) return messages.inactive;
  return null;
}

/**
 * Whether the platform Higgsfield is connected.
 *
 * A read that fails is unknown, not "not connected": an unknown answer never
 * skips a target that might well be configured, so the sync is attempted and
 * the function's own refusal decides.
 */
async function higgsfieldPlatformConnected(): Promise<boolean> {
  try {
    const status = await higgsfieldGateway.platformStatus();
    return status.connected;
  } catch {
    return true;
  }
}

/** What one target's sync ended with. */
type TargetOutcome =
  | { status: 'ok'; warning?: string }
  | { status: 'skipped'; message: string };

/**
 * Runs one target's sync. The subscription catalogue is synced through the
 * gateway, so a refusal arrives as its stable code and not as a raw HTTP
 * error, and a warning travels with a successful result.
 */
async function syncTarget(target: SyncAllTarget, messages: SyncMessages): Promise<TargetOutcome> {
  if (target.kind === 'api_key') {
    const { data, error } = await supabase.functions.invoke('ai-config', {
      body: { action: 'sync-models', provider_code: target.code },
    });
    if (error) throw error;
    if (data?.error) throw new Error(data.error);
    return { status: 'ok' };
  }
  if (target.kind === 'oauth') {
    const result = await aiProviderAuthGateway.syncModels(target.oauthProvider as OAuthProviderId);
    return { status: 'ok', warning: result.warning ?? undefined };
  }
  // Higgsfield answers 409 when the platform connection is gone. That is not
  // a failure: there is nothing to sync until the admin reconnects, so the
  // row is reported as skipped.
  const outcome = await higgsfieldGateway.syncModels();
  if (outcome.status === 'not_connected') {
    return { status: 'skipped', message: messages.higgsfieldNotConnected };
  }
  return { status: 'ok' };
}

/**
 * Runs the existing per-provider sync for every target, one after another.
 *
 * The backend owns the work: the API-key catalogues through the ai-config
 * sync-models action, the subscription catalogues through the ai-provider-auth
 * sync_models action, and Higgsfield through higgsfield-oauth sync_models. Each
 * of those actions is admin-gated, so this button cannot reach further than
 * the admin already can.
 *
 * One provider's failure is recorded and the loop continues, so a single
 * provider's outage cannot hide the state of the others.
 */
export function useSyncAllModels() {
  const queryClient = useQueryClient();
  const { t } = useTranslation(['adminai']);
  const { data: capabilities } = useAiProviderAuthCapabilities();
  const { data: aiConfig } = useAIConfiguration();
  const messages: SyncMessages = {
    apiKey: t('adminai:credentialApiKey', 'API key'),
    oauth: t('adminai:credentialOauth', 'Subscription'),
    higgsfield: t('adminai:credentialHiggsfield', 'Higgsfield'),
    inactive: t('adminai:skipProviderInactive', 'Provider inactive.'),
    notConnected: t('adminai:skipNotConnected', 'Subscription not connected.'),
    noApiKey: t('adminai:skipNoApiKey', 'No API key configured.'),
    higgsfieldNotConnected: t('adminai:skipHiggsfieldNotConnected', 'Higgsfield is not connected.'),
  };
  return useMutation({
    mutationFn: async (targets: SyncAllTarget[]): Promise<SyncAllResult[]> => {
      const results: SyncAllResult[] = [];
      for (const target of targets) {
        const credential = target.kind === 'api_key'
          ? messages.apiKey
          : target.kind === 'oauth' ? messages.oauth : messages.higgsfield;
        const label = `${target.code} (${credential})`;
        const skipped = skipReason(target, capabilities, aiConfig?.providers, messages);
        if (skipped) {
          results.push({ code: target.code, kind: target.kind, label, status: 'skipped', message: skipped });
          continue;
        }
        if (target.kind === 'api_key' && (await apiKeyPresent(target.code)) === false) {
          results.push({
            code: target.code, kind: target.kind, label, status: 'skipped', message: messages.noApiKey,
          });
          continue;
        }
        // The Higgsfield catalogue is written from the platform connection, so
        // a platform that is not connected has nothing to sync: the row is
        // skipped instead of failing the run.
        if (target.kind === 'higgsfield' && !(await higgsfieldPlatformConnected())) {
          results.push({
            code: target.code, kind: target.kind, label, status: 'skipped',
            message: messages.higgsfieldNotConnected,
          });
          continue;
        }
        try {
          const outcome = await syncTarget(target, messages);
          if (outcome.status === 'skipped') {
            results.push({
              code: target.code, kind: target.kind, label, status: 'skipped', message: outcome.message,
            });
            continue;
          }
          results.push({
            code: target.code, kind: target.kind, label, status: 'ok',
            ...(outcome.warning ? { warning: outcome.warning } : {}),
          });
        } catch (e) {
          results.push({
            code: target.code, kind: target.kind, label, status: 'error',
            message: e instanceof Error ? e.message : String(e),
          });
        }
      }
      return results;
    },
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['ai-config'] }),
      queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY }),
      // The subscription catalogue and the provider health both read the
      // catalogue that was just written.
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_AUTH_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: AI_PROVIDER_HEALTH_QUERY_KEY }),
    ]),
  });
}

export function useSyncModels() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ provider_code }: { provider_code: string }): Promise<SyncReport> => {
      const { data, error } = await supabase.functions.invoke('ai-config', { body: { action: 'sync-models', provider_code } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      return data as SyncReport;
    },
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['ai-config'] }),
      queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY }),
    ]),
  });
}
