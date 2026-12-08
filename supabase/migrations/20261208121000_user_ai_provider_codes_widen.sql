-- Widen the user-owned AI provider codes to seven and let a routing
-- preference name the credential kind.
--
-- WHY THIS EXISTS: the owner's decision (2026-12-08) is that every user can
-- connect Kimi Code (moonshot), GLM / Z.ai coding plan (zai) and the MiniMax
-- coding plan (minimax) in addition to the four codes the BYOK table already
-- admits (openai, claude, gemini, openrouter). A routing preference also has
-- to say WHICH kind of credential it means: the same provider code can be
-- reached with an API key or with an OAuth sign-in.
--
-- Plan: docs/superpowers/plans/2026-12-08-user-ai-provider-oauth-subscriptions.md
-- (v2), section 4.2. Slice 1 of 3.
--
-- APPLY AS supabase_admin. It owns the vault-touching function below;
-- postgres is not a superuser on this stack, and a REVOKE by a non-owner is a
-- WARNING that changes nothing (same reason as in 20260906120000).
--
-- Wrapped in one transaction like the sibling migrations. Everything is
-- idempotent (IF NOT EXISTS / OR REPLACE / DROP-then-CREATE / ON CONFLICT) so
-- the file replays cleanly on the PG17 harness.
--
-- Rule 2 (ARCHITECTURE.md): widening a CHECK and adding a DEFAULTED column
-- cannot break a deployed reader or writer. The deployed save-key validator
-- still refuses the three new codes until the new Edge code ships, because
-- that validator is Edge code, not this migration.
--
-- SCOPE NOTE: this migration does NOT widen
-- user_ai_routing_preferences.preferred_provider_code. That widening belongs
-- to Migration B (20261208130000_user_ai_providers_open_to_all.sql), which is
-- the GUC-guarded activation point. Keeping the two apart means the code
-- CHECK accepts the new codes only in the same change that opens the feature
-- to everyone, so a half-applied rollout cannot leave a routing preference
-- naming a provider the resolver does not know yet.

BEGIN;

-- ============================================================================
-- A. The three new provider codes must exist in public.ai_providers.
-- ============================================================================
-- WHY: public.user_ai_provider_keys.provider_code has a FOREIGN KEY to
-- public.ai_providers(provider_code). Widening its CHECK to seven codes
-- without the three missing catalog rows would make 'moonshot', 'zai' and
-- 'minimax' unusable keys: the row would pass the CHECK and fail the FK.
--
-- ON CONFLICT (provider_code) DO NOTHING: ai_providers.provider_code carries
-- a UNIQUE constraint (ai_providers_provider_code_key), so this is a safe
-- conflict target. The columns are all NOT NULL with defaults, so the insert
-- is complete.
--
-- The endpoint values are the catalog's OWN rows, not the coding-plan
-- endpoints the user tiers use. The user scope resolves its endpoint from a
-- code-level fixed map and NEVER from this table (plan v2, section 5.2), so
-- these rows exist only to satisfy the foreign key and to keep the admin
-- catalog honest about which provider codes exist. The `openrouter` row is
-- absent from the harness baseline for the same reason and is not needed
-- here: it is one of the four codes the baseline already covers.
--
-- is_active stays false for moonshot (it already is) and is set false for
-- zai and minimax: an inactive provider is not offered by the admin model
-- picker, and this migration does not activate anything for admins.
INSERT INTO public.ai_providers
  (provider_code, name, api_endpoint, api_key_env_var, api_type, auth_type,
   supports_streaming, is_active)
VALUES
  ('moonshot', 'Kimi (Moonshot)', 'https://api.moonshot.ai/v1', 'MOONSHOT_API_KEY',
   'openai', 'api_key', true, false),
  ('zai', 'Z AI', 'https://api.z.ai/api/paas/v4', 'ZAI_API_KEY',
   'openai', 'api_key', true, false),
  ('minimax', 'Minimax', 'https://api.minimax.io/v1', 'MINIMAX_API_KEY',
   'openai', 'api_key', true, false)
ON CONFLICT (provider_code) DO NOTHING;

-- ============================================================================
-- B. user_ai_provider_keys.provider_code: four codes -> seven.
-- ============================================================================
-- The inline CHECK from 20260906120000 is named
-- user_ai_provider_keys_provider_code_check by Postgres. It is dropped and
-- re-added under the SAME name, so the constraint is addressable by name
-- afterwards and no other object depends on the old definition.
ALTER TABLE public.user_ai_provider_keys
  DROP CONSTRAINT IF EXISTS user_ai_provider_keys_provider_code_check;
ALTER TABLE public.user_ai_provider_keys
  ADD CONSTRAINT user_ai_provider_keys_provider_code_check
  CHECK (provider_code IN ('openai','claude','gemini','openrouter','moonshot','zai','minimax'));

-- ============================================================================
-- C. user_ai_routing_preferences: the credential kind.
-- ============================================================================
-- preferred_auth_method says WHICH kind of credential the preference names:
-- an API key the user pasted, or an OAuth sign-in the user made. It defaults
-- to 'api_key', which is what every existing row means.
--
-- The oauth-only CHECK refuses 'gemini' with 'oauth': Gemini has no sign-in
-- in this product, so that combination could never resolve to a credential.
ALTER TABLE public.user_ai_routing_preferences
  ADD COLUMN IF NOT EXISTS preferred_auth_method text NOT NULL DEFAULT 'api_key';

ALTER TABLE public.user_ai_routing_preferences
  DROP CONSTRAINT IF EXISTS user_ai_routing_preferences_auth_method_check;
ALTER TABLE public.user_ai_routing_preferences
  ADD CONSTRAINT user_ai_routing_preferences_auth_method_check
  CHECK (preferred_auth_method IN ('api_key','oauth'));

ALTER TABLE public.user_ai_routing_preferences
  DROP CONSTRAINT IF EXISTS user_ai_routing_preferences_oauth_provider_check;
ALTER TABLE public.user_ai_routing_preferences
  ADD CONSTRAINT user_ai_routing_preferences_oauth_provider_check
  CHECK (preferred_auth_method <> 'oauth'
         OR preferred_provider_code IN ('openai','claude','openrouter','moonshot','zai','minimax'));

-- The column needs no new grant: the table-level grants to authenticated
-- (SELECT, INSERT, UPDATE, DELETE) already cover a new column, and the
-- column-level grants this table carries are on user_ai_provider_keys, not
-- here.

-- ============================================================================
-- D. save_user_ai_provider_key: accept the three new codes.
-- ============================================================================
-- The signature, the grants and the lock expression stay byte-identical:
--   pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || p_provider_code))
-- because supabase/tests/byok_provider_keys.sql asserts that the save and the
-- delete function bodies contain the identical lock expression. A drift
-- between them would silently stop the save and the delete from serialising
-- each other, which is the race this function was written to close.
CREATE OR REPLACE FUNCTION public.save_user_ai_provider_key(
  p_user_id uuid,
  p_provider_code text,
  p_api_key text,
  p_key_hint text,
  p_verified_at timestamptz
)
RETURNS TABLE(id uuid, provider_code text, key_hint text, status text, last_verified_at timestamptz, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_existing uuid;
  v_id uuid;
BEGIN
  IF p_api_key IS NULL OR btrim(p_api_key) = '' THEN
    RAISE EXCEPTION 'api key must not be empty';
  END IF;
  IF p_provider_code NOT IN ('openai','claude','gemini','openrouter','moonshot','zai','minimax') THEN
    RAISE EXCEPTION 'unknown provider: %', p_provider_code;
  END IF;

  -- Serialises overlapping saves for the same key for the rest of this
  -- transaction. Transaction-scoped (xact), so no cleanup path can leak it.
  PERFORM pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || p_provider_code));

  SELECT k.credentials_secret_id INTO v_existing
    FROM public.user_ai_provider_keys AS k
   WHERE k.user_id = p_user_id
     AND k.provider_code = p_provider_code;

  IF v_existing IS NOT NULL
     AND EXISTS (SELECT 1 FROM vault.secrets WHERE vault.secrets.id = v_existing) THEN
    PERFORM vault.update_secret(
      v_existing,
      jsonb_build_object('api_key', p_api_key)::text
    );
    v_id := v_existing;
  ELSE
    -- Dangling id (a public-only restore leaves every id dangling) is
    -- repaired the same way 20260831140000 does it: a fresh secret is
    -- created and the row write below re-points the link in the same
    -- transaction. The name is for humans sweeping vault; it is never used
    -- for lookup. gen_random_uuid keeps it unique under vault.secrets'
    -- partial unique index on name.
    v_id := vault.create_secret(
      jsonb_build_object('api_key', p_api_key)::text,
      'user_ai_provider_key:credentials:' || gen_random_uuid()::text,
      'Per-user AI provider API key for public.user_ai_provider_keys'
    );
  END IF;

  INSERT INTO public.user_ai_provider_keys
    (user_id, provider_code, credentials_secret_id, key_hint, status,
     last_verified_at, last_error_code)
  VALUES (p_user_id, p_provider_code, v_id, p_key_hint, 'active',
          p_verified_at, NULL)
  -- ON CONFLICT, not ON CONFLICT (user_id, provider_code): the RETURNS
  -- TABLE out params (notably provider_code) are plpgsql variables, so a
  -- bare column name in the inference list is an "ambiguous column
  -- reference" error at execution. The constraint name is fixed by
  -- 20260906120000 section A.
  ON CONFLICT ON CONSTRAINT user_ai_provider_keys_user_provider_key DO UPDATE SET
    credentials_secret_id = EXCLUDED.credentials_secret_id,
    key_hint = EXCLUDED.key_hint,
    status = 'active',
    last_verified_at = EXCLUDED.last_verified_at,
    last_error_code = NULL;

  RETURN QUERY
  SELECT k.id, k.provider_code, k.key_hint, k.status,
         k.last_verified_at, k.updated_at
    FROM public.user_ai_provider_keys AS k
   WHERE k.user_id = p_user_id
     AND k.provider_code = p_provider_code;
END;
$function$;

-- Named explicitly (not left to PUBLIC): this stack grants EXECUTE on new
-- functions to anon and authenticated by default privilege, and a bare
-- "REVOKE ... FROM PUBLIC" would leave them holding it (see 20260831150000).
REVOKE EXECUTE ON FUNCTION public.save_user_ai_provider_key(uuid, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_user_ai_provider_key(uuid, text, text, text, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
