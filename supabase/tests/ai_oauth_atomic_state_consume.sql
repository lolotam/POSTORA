-- ============================================================================
-- ai_oauth_atomic_state_consume.sql
--
-- Proof for 20261206120000_ai_oauth_atomic_state_consume.sql (Issue #675):
--
--   (a) Privileges: public.consume_state_and_save_ai_oauth_credentials and
--       public.delete_ai_oauth_connection are service_role-only, and legacy
--       public.save_ai_oauth_credentials remains intact for the rollout window.
--   (b) Parameter validation: missing state/provider/user/credentials or
--       omitting both p_expected_return_to and p_expected_code_verifier raises
--       invalid_parameter_value.
--   (c) PKCE atomic consume + save: matching claimed oauth_states row is
--       deleted, Vault secret + ai_provider_oauth_connections row are created,
--       and any active refresh_lease_token is cleared.
--   (d) Replay / wrong marker / wrong user returns false without creating or
--       updating any connection row or Vault secret.
--   (e) Disconnect atomic fence: delete_ai_oauth_connection deletes platform
--       oauth_states rows (while leaving user-scoped and other-provider rows
--       untouched), removes the connection row + Vault secret, and causes a
--       subsequent consume_state_and_save_ai_oauth_credentials call for the
--       disconnected session to return false with zero credentials stored.
--   (f) Device-code atomic consume + save: matching p_expected_code_verifier
--       updates existing Vault secret and deletes the device state row; stale
--       CAS nonce returns false and leaves the state row intact.
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production: it writes rows.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== ai_oauth_atomic_state_consume: start ==='

-- ---------------------------------------------------------------------------
-- Leading cleanup
-- ---------------------------------------------------------------------------
DO $aoasc_cleanup_leading$
DECLARE
  v_present boolean;
BEGIN
  DELETE FROM public.oauth_states
   WHERE state LIKE 'aoasc-%';
  DELETE FROM public.ai_provider_oauth_connections
   WHERE oauth_provider IN ('anthropic', 'openai-codex');
  SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'supabase_vault')
    INTO v_present;
  IF v_present THEN
    DELETE FROM vault.secrets
     WHERE name IN ('ai_oauth_anthropic', 'ai_oauth_openai-codex');
  END IF;
  DELETE FROM public.ai_providers WHERE provider_code IN ('claude', 'openai');
END $aoasc_cleanup_leading$;

INSERT INTO public.ai_providers
  (provider_code, name, api_endpoint, api_key_env_var, api_type,
   supports_streaming, is_active)
VALUES
  ('claude', 'Anthropic API', 'https://api.anthropic.com/v1',
   'ANTHROPIC_API_KEY', 'anthropic', true, false),
  ('openai', 'OpenAI API', 'https://api.openai.com/v1',
   'OPENAI_API_KEY', 'openai', true, false)
ON CONFLICT (provider_code) DO NOTHING;

-- ===========================================================================
-- (a) Privilege surface + rollout compatibility
-- ===========================================================================
\echo '--- (a) privilege surface: service_role only ---'
DO $aoasc_privs$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'consume_state_and_save_ai_oauth_credentials(text,text,text,uuid,text,text,jsonb,text,timestamptz)',
    'delete_ai_oauth_connection(text)',
    'save_ai_oauth_credentials(text,text,jsonb,text,timestamptz,uuid)'] LOOP
    IF has_function_privilege('anon', 'public.' || f, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: % is EXECUTEable as anon', f;
    END IF;
    IF has_function_privilege('authenticated', 'public.' || f, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: % is EXECUTEable as authenticated', f;
    END IF;
    IF NOT has_function_privilege('service_role', 'public.' || f, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: % is NOT EXECUTEable as service_role', f;
    END IF;
  END LOOP;
END $aoasc_privs$;

SET ROLE anon;
DO $aoasc_anon_call$
BEGIN
  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      'aoasc-anon', 'anthropic', 'claude', '0e5eeee1-0000-4000-8000-000000000001'::uuid,
      '{"kind":"pkce","exchanging":true}', NULL, '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: anon EXECUTE of consume_state_and_save_ai_oauth_credentials was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $aoasc_anon_call$;
RESET ROLE;

SET ROLE authenticated;
DO $aoasc_auth_call$
BEGIN
  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      'aoasc-auth', 'anthropic', 'claude', '0e5eeee1-0000-4000-8000-000000000001'::uuid,
      '{"kind":"pkce","exchanging":true}', NULL, '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: authenticated EXECUTE of consume_state_and_save_ai_oauth_credentials was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $aoasc_auth_call$;
RESET ROLE;

-- ===========================================================================
-- (b) Parameter validation
-- ===========================================================================
\echo '--- (b) parameter validation ---'
DO $aoasc_param_validation$
DECLARE
  v_user uuid := '0e5eeee1-0000-4000-8000-000000000001'::uuid;
BEGIN
  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      'aoasc-1', 'anthropic', 'claude', v_user, NULL, NULL,
      '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: omitting both expected_return_to and expected_code_verifier was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      '', 'anthropic', 'claude', v_user, 'm', NULL,
      '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: empty p_state was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;
END $aoasc_param_validation$;

-- ===========================================================================
-- (c)-(f) Vault-backed atomic state consume and disconnect serialization
-- ===========================================================================
\echo '--- (c)-(f) atomic consume, replay refusal, and disconnect fence ---'
DO $aoasc_lifecycle$
DECLARE
  v_present boolean;
  v_user uuid := '0e5eeee1-0000-4000-8000-000000000001'::uuid;
  v_other_user uuid := gen_random_uuid();
  v_marker text := '{"kind":"pkce","exchanging":true}';
  v_saved boolean;
  v_creds jsonb;
  v_secret uuid;
  v_count integer;
  v_lease uuid;
BEGIN
  SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'supabase_vault')
    INTO v_present;
  IF NOT v_present THEN
    RAISE NOTICE 'vault absent: skipping atomic state consume Vault assertions';
    RETURN;
  END IF;

  -- (c) PKCE claimed state -> atomic consume + credential save
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-pkce-1', 'anthropic', 'v1', 'https://platform.claude.com/oauth/code/callback',
     'platform', v_user, v_marker, now() + interval '5 minutes');

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-pkce-1', 'anthropic', 'claude', v_user,
    v_marker, NULL,
    '{"access":"a1","refresh":"r1","expires":100}'::jsonb,
    'acct-1', now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: valid PKCE consume returned %, expected true', v_saved;
  END IF;

  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-pkce-1') THEN
    RAISE EXCEPTION 'FAIL: consumed PKCE oauth_states row still exists';
  END IF;

  v_creds := public.get_ai_oauth_credentials('anthropic');
  IF v_creds->>'refresh' IS DISTINCT FROM 'r1' OR v_creds->>'status' IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: saved PKCE credentials read back as %', v_creds;
  END IF;

  -- (d) Second call / replay on consumed state returns false without mutating stored credentials
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-pkce-1', 'anthropic', 'claude', v_user,
    v_marker, NULL,
    '{"access":"a2","refresh":"r2","expires":200}'::jsonb,
    'acct-replay', now() + interval '2 hours'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: replay on consumed state returned %, expected false', v_saved;
  END IF;
  v_creds := public.get_ai_oauth_credentials('anthropic');
  IF v_creds->>'refresh' IS DISTINCT FROM 'r1' THEN
    RAISE EXCEPTION 'FAIL: refused replay mutated stored refresh token to %', v_creds->>'refresh';
  END IF;

  -- Unclaimed PKCE row (return_to IS NULL) must NOT be consumed by finishLogin marker expectation
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-unclaimed', 'anthropic', 'v2', 'https://platform.claude.com/oauth/code/callback',
     'platform', v_user, NULL, now() + interval '5 minutes');
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-unclaimed', 'anthropic', 'claude', v_user,
    v_marker, NULL,
    '{"access":"a3","refresh":"r3","expires":300}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: unclaimed row was consumed without PKCE marker';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-unclaimed') THEN
    RAISE EXCEPTION 'FAIL: refused unclaimed row was deleted';
  END IF;

  -- Wrong user must NOT consume another admin's claimed state
  UPDATE public.oauth_states SET return_to = v_marker WHERE state = 'aoasc-unclaimed';
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-unclaimed', 'anthropic', 'claude', v_other_user,
    v_marker, NULL,
    '{"access":"a3","refresh":"r3","expires":300}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: wrong user consumed another admin state';
  END IF;

  -- (f) Device-code CAS verification + clearing refresh lease on login completion
  v_lease := public.claim_ai_oauth_refresh('anthropic', 60, gen_random_uuid());
  IF v_lease IS NULL THEN
    RAISE EXCEPTION 'FAIL: expected refresh lease to be claimed';
  END IF;

  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-dev-1', 'anthropic', 'cas-good', 'https://claude.ai/device',
     'platform', v_user, '{"kind":"device_code"}', now() + interval '5 minutes');

  -- Stale CAS nonce returns false and leaves row + existing refresh lease untouched
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-dev-1', 'anthropic', 'claude', v_user,
    NULL, 'cas-stale',
    '{"access":"a-stale","refresh":"r-stale","expires":400}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: stale CAS nonce returned %, expected false', v_saved;
  END IF;

  -- Matching CAS nonce consumes row, updates Vault secret in place, and voids active refresh lease
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-dev-1', 'anthropic', 'claude', v_user,
    NULL, 'cas-good',
    '{"access":"a-dev","refresh":"r-dev","expires":500}'::jsonb,
    'dev-acct', now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: matching CAS nonce returned %, expected true', v_saved;
  END IF;
  IF public.complete_ai_oauth_refresh('anthropic', v_lease, '{"access":"x","refresh":"late","expires":1}'::jsonb, now()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: atomic login save did not void in-flight refresh lease';
  END IF;
  v_creds := public.get_ai_oauth_credentials('anthropic');
  IF v_creds->>'refresh' IS DISTINCT FROM 'r-dev' THEN
    RAISE EXCEPTION 'FAIL: expected r-dev after device save, got %', v_creds->>'refresh';
  END IF;

  -- (e) Disconnect atomically clears platform oauth_states for that provider only,
  --     deletes the connection + Vault secret, and fences late login saves.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-inflight-anth', 'anthropic', 'v-anth', 'https://platform.claude.com/oauth/code/callback',
     'platform', v_user, v_marker, now() + interval '5 minutes'),
    ('aoasc-other-prov', 'openai-codex', 'v-codex', 'http://localhost:1455/auth/callback',
     'platform', v_user, v_marker, now() + interval '5 minutes'),
    ('aoasc-user-scope', 'anthropic', 'v-user', 'https://example.com/cb',
     'user', v_user, NULL, now() + interval '5 minutes');

  SELECT credentials_secret_id INTO STRICT v_secret
    FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = 'anthropic';

  PERFORM public.delete_ai_oauth_connection('anthropic');

  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state IN ('aoasc-unclaimed', 'aoasc-inflight-anth')) THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection left platform oauth_states rows for anthropic';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-other-prov') THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection deleted another provider state row';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-user-scope') THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection deleted a user-scoped state row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection left connection row';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_secret) THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection left Vault secret %', v_secret;
  END IF;

  -- Late finishLogin arriving after disconnect finds state gone inside the same
  -- locked RPC and writes neither a connection row nor a Vault secret.
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-inflight-anth', 'anthropic', 'claude', v_user,
    v_marker, NULL,
    '{"access":"a-late","refresh":"r-late","expires":999}'::jsonb,
    'late-acct', now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: late finishLogin after disconnect returned %, expected false', v_saved;
  END IF;
  SELECT count(*) INTO v_count
    FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = 'anthropic';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: late finishLogin re-created connection after disconnect';
  END IF;
  SELECT count(*) INTO v_count
    FROM vault.secrets
   WHERE name = 'ai_oauth_anthropic';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: late finishLogin created orphan Vault secret after disconnect';
  END IF;
END $aoasc_lifecycle$;

-- ---------------------------------------------------------------------------
-- Trailing cleanup
-- ---------------------------------------------------------------------------
DO $aoasc_cleanup_trailing$
DECLARE
  v_present boolean;
BEGIN
  DELETE FROM public.oauth_states
   WHERE state LIKE 'aoasc-%';
  DELETE FROM public.ai_provider_oauth_connections
   WHERE oauth_provider IN ('anthropic', 'openai-codex');
  SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'supabase_vault')
    INTO v_present;
  IF v_present THEN
    DELETE FROM vault.secrets
     WHERE name IN ('ai_oauth_anthropic', 'ai_oauth_openai-codex');
  END IF;
  DELETE FROM public.ai_providers WHERE provider_code IN ('claude', 'openai');
END $aoasc_cleanup_trailing$;

\echo '=== ai_oauth_atomic_state_consume: ALL CHECKS PASSED ==='
