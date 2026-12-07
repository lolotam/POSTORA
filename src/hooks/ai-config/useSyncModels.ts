import { CHAT_LIST_POLICY_QUERY_KEY } from '@/features/ai-providers/infrastructure/chatListGateway';
import { useMutation, useQueryClient } from '@tanstack/react-query';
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
}

export interface SyncAllResult {
  code: string;
  kind: SyncAllKind;
  status: 'ok' | 'skipped' | 'error';
  message?: string;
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
  return useMutation({
    mutationFn: async (targets: SyncAllTarget[]): Promise<SyncAllResult[]> => {
      const results: SyncAllResult[] = [];
      for (const target of targets) {
        try {
          if (target.kind === 'api_key') {
            const { data, error } = await supabase.functions.invoke('ai-config', { body: { action: 'sync-models', provider_code: target.code } });
            if (error) throw error;
            if (data?.error) throw new Error(data.error);
          } else if (target.kind === 'oauth') {
            const { data, error } = await supabase.functions.invoke('ai-provider-auth', { body: { action: 'sync_models', oauth_provider: target.oauthProvider } });
            if (error) throw error;
            if (data?.error) throw new Error(data.error);
          } else {
            const { data, error } = await supabase.functions.invoke('higgsfield-oauth', { body: { action: 'sync_models' } });
            if (error) throw error;
            if (data?.error) throw new Error(data.error);
          }
          results.push({ code: target.code, kind: target.kind, status: 'ok' });
        } catch (e) {
          results.push({ code: target.code, kind: target.kind, status: 'error', message: e instanceof Error ? e.message : String(e) });
        }
      }
      return results;
    },
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ['ai-config'] }),
      queryClient.invalidateQueries({ queryKey: CHAT_LIST_POLICY_QUERY_KEY }),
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
