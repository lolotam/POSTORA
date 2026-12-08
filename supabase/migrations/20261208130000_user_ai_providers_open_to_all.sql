-- Open the user-owned AI providers to every user.
--
-- WHAT THIS DOES, and nothing else:
--   1. widens user_ai_routing_preferences.preferred_provider_code from four
--      codes to the seven codes the user's own provider list admits;
--   2. flips feature_byok_providers and feature_user_ai_oauth to true.
--
-- WHY IT IS GUARDED: this migration is the activation point of the user AI
-- provider rollout. Before it runs, the Edge code that reads these flags and
-- these codes is not deployed, so a routing preference naming 'moonshot'
-- would pass the CHECK while the deployed resolver still rejects it with
-- "Invalid AI routing preference", and that user's AI calls would fail.
--
-- The guard is the same deployment attestation the ai_models catalogue
-- CONTRACT migration uses (20261113180100): the migration refuses to run
-- unless the operator states that the new code is deployed:
--
--   SET postora.user_ai_oauth_code_deployed = true;
--
-- The db-harness proves BOTH halves of that: the migration is refused without
-- the attestation, and it succeeds with it.
--
-- WHY IT IS ONE MIGRATION AND NOT TWO: the CHECK widening and the flag flip
-- have to land together. A flag flip without the widened CHECK lets a user
-- pick a provider the preference table cannot store; a widened CHECK without
-- the flag flip lets a row name a provider the resolver does not know yet.
-- The GUC keeps the pair atomic with respect to the deploy.
--
-- Plan: docs/superpowers/plans/2026-12-08-user-ai-provider-oauth-subscriptions.md
-- (v2), section 4.3. Slice 1 of 3.
--
-- APPLY AS supabase_admin (same reason as in 20260906120000).
--
-- Idempotent: the constraint is dropped before it is re-added, and the flag
-- upserts are unconditional.

BEGIN;

-- ============================================================================
-- A. The deployment attestation.
-- ============================================================================
-- Refuses to run before the new Edge code is deployed. The check is
-- IS DISTINCT FROM 'true', so an unset setting (NULL) and any other value
-- both refuse.
DO $require_user_ai_oauth_deploy$
BEGIN
  IF current_setting('postora.user_ai_oauth_code_deployed', true) IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'OPEN requires postora.user_ai_oauth_code_deployed = true';
  END IF;
  IF to_regclass('public.user_ai_routing_preferences') IS NULL THEN
    RAISE EXCEPTION 'OPEN requires public.user_ai_routing_preferences; apply A2 first';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'user_ai_routing_preferences_auth_method_check'
       AND conrelid = 'public.user_ai_routing_preferences'::regclass
  ) THEN
    RAISE EXCEPTION 'OPEN requires user_ai_routing_preferences_auth_method_check; apply A2 first';
  END IF;
END $require_user_ai_oauth_deploy$;

-- ============================================================================
-- B. preferred_provider_code: four codes -> seven.
-- ============================================================================
-- The same drop-then-add shape A2 uses for
-- user_ai_provider_keys_provider_code_check, and under the SAME name, so the
-- constraint stays addressable by name afterwards.
--
-- 'gemini' stays in the list: it has no OAuth sign-in, but it does have an
-- API key, and the credential kind is carried by preferred_auth_method.
ALTER TABLE public.user_ai_routing_preferences
  DROP CONSTRAINT IF EXISTS user_ai_routing_preferences_preferred_provider_code_check;
ALTER TABLE public.user_ai_routing_preferences
  ADD CONSTRAINT user_ai_routing_preferences_preferred_provider_code_check
  CHECK (preferred_provider_code IN ('openai','claude','gemini','openrouter','moonshot','zai','minimax'));

-- ============================================================================
-- C. Open the two flags.
-- ============================================================================
-- feature_byok_providers: the panel and the routing preferences become
-- visible to every user.
-- feature_user_ai_oauth: user OAuth sign-in is admitted.
--
-- Both are UPSERTs, so a row that is missing (a database restored from a
-- schema-only dump) is created rather than skipped.
--
-- The upsert deliberately does NOT touch the description: an operator may
-- have edited it, and this migration has no opinion about the wording.
INSERT INTO public.app_settings (key, value, description)
VALUES ('feature_byok_providers', 'true'::jsonb,
        'Enable user-owned AI provider keys and routing')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

INSERT INTO public.app_settings (key, value, description)
VALUES ('feature_user_ai_oauth', 'true'::jsonb,
        'Enable user-owned AI provider OAuth sign-in')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

NOTIFY pgrst, 'reload schema';

COMMIT;
