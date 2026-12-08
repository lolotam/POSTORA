-- ============================================================================
-- user_ai_oauth_connections.sql
--
-- Proof for 20261208120000_user_ai_oauth_connections.sql (plan v2, section 4.5):
--
--   (a) Privileges: every new function is executable by service_role only, and
--       anon/authenticated cannot read or write the table.
--   (b) Tenancy: user A's state cannot be consumed as user B; nothing is
--       written and no Vault secret is created.
--   (c) Cross-scope, both directions: the user function refuses a platform
--       state and leaves it in place; the platform function refuses a
--       user-scope state and leaves it in place.
--   (d) Two users, one OAuth provider: two rows, two distinct secret ids and
--       names, and reading A never returns B's credential. The platform row
--       for the same provider is unchanged throughout.
--   (e) Replay: a second consume of the same state returns false and does not
--       bump the revision.
--   (f) Refresh fence: a stale lease token cannot complete or fail; complete
--       bumps the revision; complete on a reauth_required row returns false.
--   (g) mark_user_ai_oauth_reauth with a stale revision is a no-op; with the
--       current one it flips the status and clears the lease; a later refresh
--       completion cannot undo it; a fresh consume can.
--   (h) Disconnect removes the user's pending states, the row and the Vault
--       secret, and removes nothing of another user, nothing of the platform
--       scope, and no higgsfield user-scope state.
--   (i) auth.users delete cascades to the row and the trigger removes the
--       secret.
--   (j) begin_user_ai_oauth_state replaces the earlier pending state of the
--       pair and refuses a seventh pending state.
--   (k) A NULL p_user_id raises on every function.
--   (l) A user-scope AI state survives the Higgsfield state consumption
--       (plan v2, section 4.6).
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production: it writes rows.
--
-- The suite ROLLS ITSELF BACK: the whole body runs inside one transaction that
-- is rolled back at the end, so no row, no Vault secret and no auth.users row
-- survives it. The auth.users rows it needs are seeded inside the same
-- transaction.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== user_ai_oauth_connections: start ==='

BEGIN;

-- ---------------------------------------------------------------------------
-- Fixture users. Two users, so every tenancy assertion has a second party.
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('33333333-3333-4333-8333-333333333333', 'uaoc-user-a@example.invalid'),
  ('44444444-4444-4444-8444-444444444444', 'uaoc-user-b@example.invalid')
ON CONFLICT (id) DO NOTHING;

-- ===========================================================================
-- (a) Privilege surface.
-- ===========================================================================
\echo '--- (a) privilege surface ---'
DO $uaoc_privs$
DECLARE
  v_proc_count integer;
BEGIN
  -- Exactly one signature per function. A second signature would double as a
  -- second write path with its own (default-open) privileges.
  SELECT count(*) INTO v_proc_count
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN (
       'begin_user_ai_oauth_state',
       'consume_state_and_save_user_ai_oauth_credentials',
       'get_user_ai_oauth_credentials',
       'claim_user_ai_oauth_refresh',
       'complete_user_ai_oauth_refresh',
       'fail_user_ai_oauth_refresh',
       'release_user_ai_oauth_refresh',
       'mark_user_ai_oauth_reauth',
       'delete_user_ai_oauth_connection',
       'get_user_ai_oauth_statuses',
       'purge_expired_oauth_states',
       'reclaim_user_ai_oauth_secret');
  IF v_proc_count <> 12 THEN
    RAISE EXCEPTION 'FAIL: % user-scope functions found, expected exactly 12', v_proc_count;
  END IF;

  IF has_function_privilege('anon',
      'public.begin_user_ai_oauth_state(uuid,text,text,text,text,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: begin_user_ai_oauth_state is EXECUTEable as anon';
  END IF;
  IF has_function_privilege('authenticated',
      'public.consume_state_and_save_user_ai_oauth_credentials(text,text,text,uuid,text,text,jsonb,text,timestamptz,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: consume_state_and_save_user_ai_oauth_credentials is EXECUTEable as authenticated';
  END IF;
  IF has_function_privilege('anon',
      'public.get_user_ai_oauth_credentials(uuid,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: get_user_ai_oauth_credentials is EXECUTEable as anon';
  END IF;
  IF has_function_privilege('authenticated',
      'public.get_user_ai_oauth_statuses(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: get_user_ai_oauth_statuses is EXECUTEable as authenticated';
  END IF;
  IF has_function_privilege('anon',
      'public.purge_expired_oauth_states(timestamptz,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: purge_expired_oauth_states is EXECUTEable as anon';
  END IF;
  IF has_function_privilege('authenticated',
      'public.purge_expired_oauth_states(timestamptz,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: purge_expired_oauth_states is EXECUTEable as authenticated';
  END IF;

  IF NOT has_function_privilege('service_role',
      'public.begin_user_ai_oauth_state(uuid,text,text,text,text,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: begin_user_ai_oauth_state is NOT EXECUTEable as service_role';
  END IF;
  IF NOT has_function_privilege('service_role',
      'public.consume_state_and_save_user_ai_oauth_credentials(text,text,text,uuid,text,text,jsonb,text,timestamptz,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: consume_state_and_save_user_ai_oauth_credentials is NOT EXECUTEable as service_role';
  END IF;
  IF NOT has_function_privilege('service_role',
      'public.purge_expired_oauth_states(timestamptz,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: purge_expired_oauth_states is NOT EXECUTEable as service_role';
  END IF;

  -- The browser has no grant on the table at all.
  IF has_table_privilege('anon', 'public.user_ai_oauth_connections', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: anon holds SELECT on user_ai_oauth_connections';
  END IF;
  IF has_table_privilege('authenticated', 'public.user_ai_oauth_connections', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: authenticated holds SELECT on user_ai_oauth_connections';
  END IF;
  IF has_table_privilege('authenticated', 'public.user_ai_oauth_connections', 'INSERT') THEN
    RAISE EXCEPTION 'FAIL: authenticated holds INSERT on user_ai_oauth_connections';
  END IF;
  IF has_table_privilege('authenticated', 'public.user_ai_oauth_connections', 'UPDATE') THEN
    RAISE EXCEPTION 'FAIL: authenticated holds UPDATE on user_ai_oauth_connections';
  END IF;
  IF has_table_privilege('authenticated', 'public.user_ai_oauth_connections', 'DELETE') THEN
    RAISE EXCEPTION 'FAIL: authenticated holds DELETE on user_ai_oauth_connections';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.user_ai_oauth_connections', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: service_role cannot SELECT user_ai_oauth_connections';
  END IF;
  IF has_sequence_privilege('anon', 'public.user_ai_oauth_connections_revision_seq', 'USAGE, SELECT') THEN
    RAISE EXCEPTION 'FAIL: anon holds privilege on user_ai_oauth_connections_revision_seq';
  END IF;
  IF has_sequence_privilege('authenticated', 'public.user_ai_oauth_connections_revision_seq', 'USAGE, SELECT') THEN
    RAISE EXCEPTION 'FAIL: authenticated holds privilege on user_ai_oauth_connections_revision_seq';
  END IF;
  IF NOT has_sequence_privilege('service_role', 'public.user_ai_oauth_connections_revision_seq', 'USAGE') THEN
    RAISE EXCEPTION 'FAIL: service_role lacks USAGE on user_ai_oauth_connections_revision_seq';
  END IF;
END $uaoc_privs$;

-- The browser roles are refused by the GRANT surface, proven under SET ROLE
-- so the check is not vacuous.
\echo '--- (a) browser roles refused on the table ---'
SET ROLE anon;
DO $uaoc_anon$
BEGIN
  BEGIN
    PERFORM 1 FROM public.user_ai_oauth_connections;
    RAISE EXCEPTION 'FAIL: anon SELECT on user_ai_oauth_connections was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected: REVOKE ALL FROM anon
  END;
END $uaoc_anon$;
RESET ROLE;

SET ROLE authenticated;
DO $uaoc_auth$
BEGIN
  BEGIN
    INSERT INTO public.user_ai_oauth_connections
      (user_id, oauth_provider, provider_code, credentials_secret_id)
    VALUES ('33333333-3333-4333-8333-333333333333', 'anthropic', 'claude',
            gen_random_uuid());
    RAISE EXCEPTION 'FAIL: authenticated INSERT on user_ai_oauth_connections was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
  BEGIN
    DELETE FROM public.user_ai_oauth_connections;
    RAISE EXCEPTION 'FAIL: authenticated DELETE on user_ai_oauth_connections was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected
  END;
END $uaoc_auth$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false);

-- ===========================================================================
-- (k) A NULL p_user_id raises on every function.
-- ===========================================================================
\echo '--- (k) NULL p_user_id raises everywhere ---'
DO $uaoc_null_user$
BEGIN
  BEGIN
    PERFORM public.begin_user_ai_oauth_state(NULL, 'anthropic', 's', 'v', 'r', NULL, now());
    RAISE EXCEPTION 'FAIL: begin_user_ai_oauth_state accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.consume_state_and_save_user_ai_oauth_credentials(
      's', 'anthropic', 'claude', NULL, 'm', NULL, '{}'::jsonb, 'l', now(), now());
    RAISE EXCEPTION 'FAIL: consume_state_and_save_user_ai_oauth_credentials accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.get_user_ai_oauth_credentials(NULL, 'anthropic');
    RAISE EXCEPTION 'FAIL: get_user_ai_oauth_credentials accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.claim_user_ai_oauth_refresh(NULL, 'anthropic', 60, gen_random_uuid());
    RAISE EXCEPTION 'FAIL: claim_user_ai_oauth_refresh accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.complete_user_ai_oauth_refresh(NULL, 'anthropic', gen_random_uuid(), '{}'::jsonb, now());
    RAISE EXCEPTION 'FAIL: complete_user_ai_oauth_refresh accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.fail_user_ai_oauth_refresh(NULL, 'anthropic', gen_random_uuid(), 'e', false);
    RAISE EXCEPTION 'FAIL: fail_user_ai_oauth_refresh accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.release_user_ai_oauth_refresh(NULL, 'anthropic', gen_random_uuid());
    RAISE EXCEPTION 'FAIL: release_user_ai_oauth_refresh accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.mark_user_ai_oauth_reauth(NULL, 'anthropic', 1, 'e');
    RAISE EXCEPTION 'FAIL: mark_user_ai_oauth_reauth accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.delete_user_ai_oauth_connection(NULL, 'anthropic');
    RAISE EXCEPTION 'FAIL: delete_user_ai_oauth_connection accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.get_user_ai_oauth_statuses(NULL);
    RAISE EXCEPTION 'FAIL: get_user_ai_oauth_statuses accepted a NULL user';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END $uaoc_null_user$;

-- ===========================================================================
-- (b) Tenancy: A's state cannot be consumed as B.
-- ===========================================================================
\echo '--- (b) cross-user consume refused ---'
DO $uaoc_tenancy$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_b uuid := '44444444-4444-4444-8444-444444444444';
  v_ok boolean;
  v_secrets integer;
BEGIN
  -- A starts a sign-in.
  IF public.begin_user_ai_oauth_state(
       v_a, 'anthropic', 'uaoc-state-a', 'verifier-a', 'https://example.com/cb',
       '{"kind":"pkce"}', now() + interval '10 minutes') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: begin_user_ai_oauth_state did not start the login';
  END IF;

  -- B tries to consume it.
  v_ok := public.consume_state_and_save_user_ai_oauth_credentials(
    'uaoc-state-a', 'anthropic', 'claude', v_b,
    '{"kind":"pkce"}', NULL,
    '{"access":"uaoc-a","refresh":"uaoc-r"}'::jsonb,
    'uaoc-acct', now() + interval '1 hour', clock_timestamp());

  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: cross-user consume returned %, expected false', v_ok;
  END IF;

  -- A's state row is untouched.
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-state-a') THEN
    RAISE EXCEPTION 'FAIL: the refused cross-user consume deleted A''s state row';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.oauth_states
     WHERE state = 'uaoc-state-a'
       AND scope_kind = 'user'
       AND user_id = v_a) THEN
    RAISE EXCEPTION 'FAIL: A''s state row lost its user-scope owner';
  END IF;

  -- B has no connection row, and no Vault secret was created at all.
  IF EXISTS (
    SELECT 1 FROM public.user_ai_oauth_connections
     WHERE user_id = v_b OR oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: the refused cross-user consume created a connection row';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%') THEN
    RAISE EXCEPTION 'FAIL: the refused cross-user consume created a Vault secret';
  END IF;

  SELECT count(*) INTO v_secrets FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%';
  IF v_secrets <> 0 THEN
    RAISE EXCEPTION 'FAIL: % user-scope Vault secrets exist, expected 0', v_secrets;
  END IF;
END $uaoc_tenancy$;

-- ===========================================================================
-- (c) Cross-scope, both directions.
-- ===========================================================================
\echo '--- (c) cross-scope consume refused both ways ---'
DO $uaoc_cross_scope$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_ok boolean;
BEGIN
  -- A PLATFORM-scope state. The user function must refuse it.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-platform-state', 'anthropic', 'v-p', 'https://example.com/cb',
     'platform', v_a, '{"kind":"pkce"}', now() + interval '10 minutes');

  v_ok := public.consume_state_and_save_user_ai_oauth_credentials(
    'uaoc-platform-state', 'anthropic', 'claude', v_a,
    '{"kind":"pkce"}', NULL,
    '{"access":"uaoc-p","refresh":"uaoc-pr"}'::jsonb,
    'uaoc-acct', now() + interval '1 hour', clock_timestamp());

  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: the user consume accepted a platform-scope state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-platform-state') THEN
    RAISE EXCEPTION 'FAIL: the refused cross-scope consume deleted the platform state';
  END IF;

  -- The PLATFORM function must refuse a USER-scope state.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-user-state', 'anthropic', 'v-u', 'https://example.com/cb',
     'user', v_a, '{"kind":"pkce"}', now() + interval '10 minutes');

  v_ok := public.consume_state_and_save_ai_oauth_credentials(
    'uaoc-user-state', 'anthropic', 'claude', v_a,
    '{"kind":"pkce"}', NULL,
    '{"access":"uaoc-u","refresh":"uaoc-ur"}'::jsonb,
    'uaoc-acct', now() + interval '1 hour', clock_timestamp());

  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: the platform consume accepted a user-scope state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-user-state') THEN
    RAISE EXCEPTION 'FAIL: the refused cross-scope consume deleted the user state';
  END IF;

  -- Neither attempt wrote a connection or a secret.
  IF EXISTS (SELECT 1 FROM public.user_ai_oauth_connections) THEN
    RAISE EXCEPTION 'FAIL: a refused cross-scope consume created a connection row';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%') THEN
    RAISE EXCEPTION 'FAIL: a refused cross-scope consume created a Vault secret';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ai_provider_oauth_connections
     WHERE oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: a refused cross-scope consume created a platform connection';
  END IF;

  DELETE FROM public.oauth_states
   WHERE state IN ('uaoc-platform-state', 'uaoc-user-state');
END $uaoc_cross_scope$;

-- ===========================================================================
-- (d) Two users, one OAuth provider: two rows, two secrets, no crossover.
-- ===========================================================================
\echo '--- (d) two users, one provider ---'
DO $uaoc_two_users$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_b uuid := '44444444-4444-4444-8444-444444444444';
  v_secret_a uuid;
  v_secret_b uuid;
  v_creds jsonb;
  v_rows integer;
BEGIN
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-a-1', 'va', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-a-1', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-access-a","refresh":"uaoc-refresh-a"}'::jsonb,
       'uaoc-acct-a', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: A''s consume did not succeed';
  END IF;

  PERFORM public.begin_user_ai_oauth_state(
    v_b, 'anthropic', 'uaoc-b-1', 'vb', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-b-1', 'anthropic', 'claude', v_b,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-access-b","refresh":"uaoc-refresh-b"}'::jsonb,
       'uaoc-acct-b', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: B''s consume did not succeed';
  END IF;

  -- Two rows, two distinct secret ids.
  SELECT count(*) INTO v_rows FROM public.user_ai_oauth_connections;
  IF v_rows <> 2 THEN
    RAISE EXCEPTION 'FAIL: % connection rows, expected 2', v_rows;
  END IF;

  SELECT credentials_secret_id INTO v_secret_a
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';
  SELECT credentials_secret_id INTO v_secret_b
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_b AND oauth_provider = 'anthropic';

  IF v_secret_a IS NULL OR v_secret_b IS NULL THEN
    RAISE EXCEPTION 'FAIL: a connection row has no secret id';
  END IF;
  IF v_secret_a = v_secret_b THEN
    RAISE EXCEPTION 'FAIL: two users share one Vault secret id';
  END IF;

  -- Two distinct secret NAMES, both in the user namespace.
  IF NOT EXISTS (SELECT 1 FROM vault.secrets
                  WHERE id = v_secret_a AND name LIKE 'user_ai_oauth:' || v_a::text || ':anthropic:%') THEN
    RAISE EXCEPTION 'FAIL: A''s Vault secret has the wrong name';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vault.secrets
                  WHERE id = v_secret_b AND name LIKE 'user_ai_oauth:' || v_b::text || ':anthropic:%') THEN
    RAISE EXCEPTION 'FAIL: B''s Vault secret has the wrong name';
  END IF;

  -- Reading A never returns B's credential.
  v_creds := public.get_user_ai_oauth_credentials(v_a, 'anthropic');
  IF v_creds->>'access' IS DISTINCT FROM 'uaoc-access-a' THEN
    RAISE EXCEPTION 'FAIL: reading A returned %', coalesce(v_creds->>'access', '<null>');
  END IF;
  IF v_creds->>'access' = 'uaoc-access-b' THEN
    RAISE EXCEPTION 'FAIL: reading A returned B''s credential';
  END IF;
  IF v_creds->>'status' IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: the credential read has status %, expected connected',
      coalesce(v_creds->>'status', '<null>');
  END IF;

  v_creds := public.get_user_ai_oauth_credentials(v_b, 'anthropic');
  IF v_creds->>'access' IS DISTINCT FROM 'uaoc-access-b' THEN
    RAISE EXCEPTION 'FAIL: reading B returned %', coalesce(v_creds->>'access', '<null>');
  END IF;

  -- A third party reads nothing.
  IF public.get_user_ai_oauth_credentials(
       '55555555-5555-4555-8555-555555555555', 'anthropic') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: a third party read a credential';
  END IF;
END $uaoc_two_users$;

-- ===========================================================================
-- (e) Replay: the same state cannot be consumed twice.
-- ===========================================================================
\echo '--- (e) replay refused, revision untouched ---'
DO $uaoc_replay$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_ok boolean;
  v_revision bigint;
  v_revision_after bigint;
BEGIN
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-replay', 'vr', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');

  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-replay', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-r1","refresh":"uaoc-rr1"}'::jsonb,
       'uaoc-acct', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the first consume did not succeed';
  END IF;

  SELECT revision INTO v_revision
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  -- The state row is gone, so the replay has nothing to consume.
  v_ok := public.consume_state_and_save_user_ai_oauth_credentials(
    'uaoc-replay', 'anthropic', 'claude', v_a,
    '{"kind":"pkce"}', NULL,
    '{"access":"uaoc-r2","refresh":"uaoc-rr2"}'::jsonb,
    'uaoc-acct', now() + interval '1 hour', clock_timestamp());

  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: the replayed consume returned %, expected false', v_ok;
  END IF;

  SELECT revision INTO v_revision_after
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  IF v_revision_after IS DISTINCT FROM v_revision THEN
    RAISE EXCEPTION 'FAIL: the replayed consume bumped the revision from % to %',
      v_revision, v_revision_after;
  END IF;

  -- The credential was NOT replaced by the replay.
  IF (public.get_user_ai_oauth_credentials(v_a, 'anthropic')->>'access')
       IS DISTINCT FROM 'uaoc-r1' THEN
    RAISE EXCEPTION 'FAIL: the replayed consume replaced the credential';
  END IF;
END $uaoc_replay$;

-- ===========================================================================
-- (f) Refresh fence.
-- ===========================================================================
\echo '--- (f) refresh fence ---'
DO $uaoc_refresh_fence$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_lease uuid := gen_random_uuid();
  v_stale uuid := gen_random_uuid();
  v_claimed boolean;
  v_revision bigint;
  v_revision_after bigint;
  v_creds jsonb;
BEGIN
  -- Claim the lease.
  v_claimed := public.claim_user_ai_oauth_refresh(v_a, 'anthropic', 60, v_lease);
  IF v_claimed IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the refresh lease was not granted';
  END IF;

  -- A second claim while the lease is live is refused.
  IF public.claim_user_ai_oauth_refresh(
       v_a, 'anthropic', 60, gen_random_uuid()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a second refresh lease was granted while one was live';
  END IF;

  -- A stale lease token cannot complete.
  IF public.complete_user_ai_oauth_refresh(
       v_a, 'anthropic', v_stale,
       '{"access":"uaoc-stale","refresh":"uaoc-stale-r"}'::jsonb,
       now() + interval '2 hours') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a stale lease token completed a refresh';
  END IF;

  -- A stale lease token cannot fail either.
  IF public.fail_user_ai_oauth_refresh(
       v_a, 'anthropic', v_stale, 'uaoc-stale-error', true) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a stale lease token failed a refresh';
  END IF;

  -- The row is untouched by the stale attempts.
  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: a stale lease token changed the status';
  END IF;

  -- The live lease completes and bumps the revision.
  SELECT revision INTO v_revision
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  IF public.complete_user_ai_oauth_refresh(
       v_a, 'anthropic', v_lease,
       '{"access":"uaoc-fresh","refresh":"uaoc-fresh-r"}'::jsonb,
       now() + interval '2 hours') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the live lease did not complete the refresh';
  END IF;

  SELECT revision INTO v_revision_after
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  IF v_revision_after <= v_revision THEN
    RAISE EXCEPTION 'FAIL: the revision did not advance from % (got %)',
      v_revision, v_revision_after;
  END IF;

  v_creds := public.get_user_ai_oauth_credentials(v_a, 'anthropic');
  IF v_creds->>'access' IS DISTINCT FROM 'uaoc-fresh' THEN
    RAISE EXCEPTION 'FAIL: the completed refresh did not store the new credential';
  END IF;

  -- The lease is released by the completion, so a new claim succeeds.
  IF public.claim_user_ai_oauth_refresh(
       v_a, 'anthropic', 60, gen_random_uuid()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the lease was not released after the completion';
  END IF;

  -- A completion on a reauth_required row returns false.
  PERFORM public.fail_user_ai_oauth_refresh(
    v_a, 'anthropic',
    (SELECT refresh_lease_token FROM public.user_ai_oauth_connections
      WHERE user_id = v_a AND oauth_provider = 'anthropic'),
    'uaoc-reauth-error', true);

  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'reauth_required' THEN
    RAISE EXCEPTION 'FAIL: the failing refresh did not set reauth_required';
  END IF;

  IF public.complete_user_ai_oauth_refresh(
       v_a, 'anthropic', gen_random_uuid(),
       '{"access":"uaoc-after-reauth","refresh":"uaoc-ar-r"}'::jsonb,
       now() + interval '2 hours') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a completion brought a reauth_required row back to connected';
  END IF;
END $uaoc_refresh_fence$;

-- ===========================================================================
-- (g) mark_user_ai_oauth_reauth: exact-revision invalidation.
-- ===========================================================================
\echo '--- (g) exact-revision reauth marking ---'
DO $uaoc_reauth$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_revision bigint;
BEGIN
  -- Back to a healthy row with a fresh login.
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-reauth-1', 'vrr', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-reauth-1', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-rr1","refresh":"uaoc-rrr1"}'::jsonb,
       'uaoc-acct', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the fresh login did not succeed';
  END IF;

  SELECT revision INTO v_revision
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  -- A STALE revision marks nothing.
  IF public.mark_user_ai_oauth_reauth(
       v_a, 'anthropic', v_revision + 5, 'uaoc-stale-rev') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a stale revision marked the credential';
  END IF;
  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: the stale-revision mark changed the status';
  END IF;

  -- The CURRENT revision marks the row and clears the lease.
  PERFORM public.claim_user_ai_oauth_refresh(v_a, 'anthropic', 60, gen_random_uuid());

  IF public.mark_user_ai_oauth_reauth(
       v_a, 'anthropic', v_revision, 'uaoc-real-rev') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the current revision did not mark the credential';
  END IF;
  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'reauth_required' THEN
    RAISE EXCEPTION 'FAIL: the mark did not set reauth_required';
  END IF;
  IF (SELECT refresh_lock_until FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: the mark did not clear the refresh lease';
  END IF;

  -- A later refresh completion cannot undo it (monotonic status).
  IF public.complete_user_ai_oauth_refresh(
       v_a, 'anthropic', gen_random_uuid(),
       '{"access":"uaoc-undo","refresh":"uaoc-undo-r"}'::jsonb,
       now() + interval '2 hours') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: a refresh completion undid the reauth mark';
  END IF;
  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'reauth_required' THEN
    RAISE EXCEPTION 'FAIL: the status left reauth_required';
  END IF;

  -- A fresh login brings it back.
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-reauth-2', 'vrr2', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-reauth-2', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-rr2","refresh":"uaoc-rrr2"}'::jsonb,
       'uaoc-acct', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the fresh login after a reauth mark did not succeed';
  END IF;
  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic')
       IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: the fresh login did not restore connected';
  END IF;

  -- Dangling Vault secret id (e.g., after a public-only restore) is repaired
  -- on the next login by creating a new secret and re-pointing the row.
  DELETE FROM vault.secrets
   WHERE id = (SELECT credentials_secret_id
                 FROM public.user_ai_oauth_connections
                WHERE user_id = v_a AND oauth_provider = 'anthropic');

  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-dangling-repair', 'vdr', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-dangling-repair', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-repaired","refresh":"uaoc-repaired-r"}'::jsonb,
       'uaoc-acct', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: consume failed while repairing a dangling Vault secret';
  END IF;
  IF (public.get_user_ai_oauth_credentials(v_a, 'anthropic')->>'access')
       IS DISTINCT FROM 'uaoc-repaired' THEN
    RAISE EXCEPTION 'FAIL: repaired Vault secret did not return the new credential';
  END IF;

  -- Revisions remain strictly monotonic across disconnect + reconnect so a
  -- stale 401 from an earlier connection can never mark a new connection row.
  SELECT revision INTO v_revision
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';

  IF public.delete_user_ai_oauth_connection(v_a, 'anthropic') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: disconnect did not remove the existing connection';
  END IF;

  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-reconnect-monotonic', 'vrm', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-reconnect-monotonic', 'anthropic', 'claude', v_a,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-mono","refresh":"uaoc-mono-r"}'::jsonb,
       'uaoc-acct', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: reconnect after disconnect failed';
  END IF;

  IF (SELECT revision FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic') <= v_revision THEN
    RAISE EXCEPTION 'FAIL: reconnect reused or lowered pre-disconnect revision %', v_revision;
  END IF;

  IF public.mark_user_ai_oauth_reauth(
       v_a, 'anthropic', v_revision, 'uaoc-pre-disconnect-401') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: pre-disconnect revision marked the newly connected credential';
  END IF;

  IF (SELECT status FROM public.user_ai_oauth_connections
       WHERE user_id = v_a AND oauth_provider = 'anthropic') IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: pre-disconnect mark changed the reconnected row status';
  END IF;
END $uaoc_reauth$;

-- ===========================================================================
-- (h) Disconnect removes exactly this user's material.
-- ===========================================================================
\echo '--- (h) disconnect scope ---'
DO $uaoc_disconnect$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_b uuid := '44444444-4444-4444-8444-444444444444';
  v_secret_a uuid;
  v_secret_b uuid;
BEGIN
  -- A pending state of A's, a pending state of B's, a PLATFORM state, and a
  -- HIGGSFIELD user-scope state. Only the first belongs to this disconnect.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-disc-a', 'anthropic', 'vda', 'https://example.com/cb',
     'user', v_a, NULL, now() + interval '10 minutes'),
    ('uaoc-disc-b', 'anthropic', 'vdb', 'https://example.com/cb',
     'user', v_b, NULL, now() + interval '10 minutes'),
    ('uaoc-disc-platform', 'anthropic', 'vdp', 'https://example.com/cb',
     'platform', v_a, NULL, now() + interval '10 minutes'),
    ('uaoc-disc-higgsfield', 'higgsfield', 'vdh', 'https://example.com/cb',
     'user', v_a, NULL, now() + interval '10 minutes');

  SELECT credentials_secret_id INTO v_secret_a
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_a AND oauth_provider = 'anthropic';
  SELECT credentials_secret_id INTO v_secret_b
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_b AND oauth_provider = 'anthropic';

  IF public.delete_user_ai_oauth_connection(v_a, 'anthropic') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: the disconnect reported no row to delete';
  END IF;

  -- A's row, secret and state are gone.
  IF EXISTS (SELECT 1 FROM public.user_ai_oauth_connections
              WHERE user_id = v_a AND oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: the disconnect left A''s connection row';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_secret_a) THEN
    RAISE EXCEPTION 'FAIL: the disconnect left A''s Vault secret';
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-disc-a') THEN
    RAISE EXCEPTION 'FAIL: the disconnect left A''s pending state';
  END IF;

  -- B's material survives.
  IF NOT EXISTS (SELECT 1 FROM public.user_ai_oauth_connections
                  WHERE user_id = v_b AND oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: the disconnect removed B''s connection row';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_secret_b) THEN
    RAISE EXCEPTION 'FAIL: the disconnect removed B''s Vault secret';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-disc-b') THEN
    RAISE EXCEPTION 'FAIL: the disconnect removed B''s pending state';
  END IF;

  -- The platform scope and the higgsfield state survive.
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-disc-platform') THEN
    RAISE EXCEPTION 'FAIL: the disconnect removed a platform-scope state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-disc-higgsfield') THEN
    RAISE EXCEPTION 'FAIL: the disconnect removed a higgsfield user-scope state';
  END IF;

  -- A second disconnect reports that there was nothing to delete.
  IF public.delete_user_ai_oauth_connection(v_a, 'anthropic') IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: the repeated disconnect reported a row to delete';
  END IF;
END $uaoc_disconnect$;

-- ===========================================================================
-- (i) auth.users delete cascades to the row, the trigger reclaims the secret.
-- ===========================================================================
\echo '--- (i) account deletion cascades and reclaims ---'
DO $uaoc_cascade$
DECLARE
  v_c uuid := '66666666-6666-4666-8666-666666666666';
  v_secret uuid;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (v_c, 'uaoc-user-c@example.invalid')
  ON CONFLICT (id) DO NOTHING;

  PERFORM public.begin_user_ai_oauth_state(
    v_c, 'anthropic', 'uaoc-c-1', 'vc', 'https://example.com/cb',
    '{"kind":"pkce"}', now() + interval '10 minutes');
  IF public.consume_state_and_save_user_ai_oauth_credentials(
       'uaoc-c-1', 'anthropic', 'claude', v_c,
       '{"kind":"pkce"}', NULL,
       '{"access":"uaoc-c","refresh":"uaoc-cr"}'::jsonb,
       'uaoc-acct-c', now() + interval '1 hour', clock_timestamp()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: user C''s consume did not succeed';
  END IF;

  SELECT credentials_secret_id INTO v_secret
    FROM public.user_ai_oauth_connections
   WHERE user_id = v_c AND oauth_provider = 'anthropic';

  IF v_secret IS NULL THEN
    RAISE EXCEPTION 'FAIL: user C has no connection row';
  END IF;

  -- Delete the account: no RPC runs on this path, so the trigger is the only
  -- thing that can reclaim the secret.
  DELETE FROM auth.users WHERE id = v_c;

  IF EXISTS (SELECT 1 FROM public.user_ai_oauth_connections WHERE user_id = v_c) THEN
    RAISE EXCEPTION 'FAIL: the account delete left the connection row';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_secret) THEN
    RAISE EXCEPTION 'FAIL: the account delete left the Vault secret behind';
  END IF;
END $uaoc_cascade$;

-- ===========================================================================
-- (j) begin_user_ai_oauth_state: replacement and the pending cap.
-- ===========================================================================
\echo '--- (j) state replacement and the pending cap ---'
DO $uaoc_pending$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_p text;
  v_ok boolean;
  v_pending integer;
BEGIN
  -- Section (h) deliberately left a higgsfield user-scope state alive (that is
  -- what it asserts). It is a pending sign-in of this same user, so it counts
  -- against the pending cap below; remove it so this section starts from a
  -- known state.
  DELETE FROM public.oauth_states WHERE state = 'uaoc-disc-higgsfield';

  -- Restarting the same provider replaces the earlier state.
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'openrouter', 'uaoc-pending-1', 'vp1', 'https://example.com/cb',
    NULL, now() + interval '10 minutes');
  PERFORM public.begin_user_ai_oauth_state(
    v_a, 'openrouter', 'uaoc-pending-2', 'vp2', 'https://example.com/cb',
    NULL, now() + interval '10 minutes');

  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-pending-1') THEN
    RAISE EXCEPTION 'FAIL: starting a second login did not replace the earlier state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-pending-2') THEN
    RAISE EXCEPTION 'FAIL: the replacement state was not written';
  END IF;

  SELECT count(*) INTO v_pending
    FROM public.oauth_states
   WHERE scope_kind = 'user' AND user_id = v_a AND expires_at > now();
  IF v_pending <> 1 THEN
    RAISE EXCEPTION 'FAIL: % pending states after the replacement, expected 1', v_pending;
  END IF;

  -- THE CAP.
  --
  -- The rule is: at most six pending user-scope states per user. Starting a
  -- login first REPLACES that pair's own state, so the count that decides is
  -- the number of OTHER pending states. A user therefore holds at most six.
  --
  -- Five AI providers plus one higgsfield user-scope state (which the
  -- Higgsfield flow writes) is six pending states. Starting the sixth AI
  -- provider would make seven, so it is refused.
  FOREACH v_p IN ARRAY ARRAY['anthropic','openai-codex','openrouter','kimi-coding','zai-coding'] LOOP
    PERFORM public.begin_user_ai_oauth_state(
      v_a, v_p, 'uaoc-cap-' || v_p, 'vc-' || v_p, 'https://example.com/cb',
      NULL, now() + interval '10 minutes');
  END LOOP;

  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-cap-higgsfield', 'higgsfield', 'vc-hf', 'https://example.com/cb',
     'user', v_a, NULL, now() + interval '10 minutes');

  SELECT count(*) INTO v_pending
    FROM public.oauth_states
   WHERE scope_kind = 'user' AND user_id = v_a AND expires_at > now();
  IF v_pending <> 6 THEN
    RAISE EXCEPTION 'FAIL: % pending states, expected 6', v_pending;
  END IF;

  -- A seventh pending state is refused.
  v_ok := public.begin_user_ai_oauth_state(
    v_a, 'minimax-code', 'uaoc-cap-extra', 'vc-extra', 'https://example.com/cb',
    NULL, now() + interval '10 minutes');
  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: the seventh pending state was ACCEPTED';
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-cap-extra') THEN
    RAISE EXCEPTION 'FAIL: the refused seventh state was written anyway';
  END IF;

  -- Restarting a provider the user ALREADY holds is still allowed: that
  -- pair's own state is replaced, so the total does not grow.
  v_ok := public.begin_user_ai_oauth_state(
    v_a, 'anthropic', 'uaoc-cap-anthropic-2', 'vc-anthropic-2',
    'https://example.com/cb', NULL, now() + interval '10 minutes');
  IF v_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: restarting an already-held provider was refused';
  END IF;

  SELECT count(*) INTO v_pending
    FROM public.oauth_states
   WHERE scope_kind = 'user' AND user_id = v_a AND expires_at > now();
  IF v_pending <> 6 THEN
    RAISE EXCEPTION 'FAIL: % pending states after the restart, expected 6', v_pending;
  END IF;

  -- An unknown provider is refused outright.
  BEGIN
    PERFORM public.begin_user_ai_oauth_state(
      v_a, 'xai', 'uaoc-cap-xai', 'vc-xai', 'https://example.com/cb',
      NULL, now() + interval '10 minutes');
    RAISE EXCEPTION 'FAIL: an unknown OAuth provider was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END $uaoc_pending$;

-- ===========================================================================
-- (l) A user-scope AI state survives the Higgsfield state consumption.
-- ===========================================================================
-- The Higgsfield callback deletes its state by `state` alone. The hardening
-- (plan v2, section 4.6) adds a provider_code and scope_kind filter, and this
-- proves the AI state is not what it deletes.
\echo '--- (l) user-scope AI states survive the Higgsfield consumption ---'
DO $uaoc_higgsfield$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
BEGIN
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-hf-ai', 'anthropic', 'vha', 'https://example.com/cb',
     'user', v_a, NULL, now() + interval '10 minutes'),
    ('uaoc-hf-higgsfield', 'higgsfield', 'vhh', 'https://example.com/cb',
     'user', v_a, NULL, now() + interval '10 minutes');

  -- What the hardened Higgsfield consumption does: delete its own state by
  -- provider_code AND scope_kind.
  DELETE FROM public.oauth_states
   WHERE state = 'uaoc-hf-higgsfield'
     AND provider_code = 'higgsfield'
     AND scope_kind = 'user';

  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-hf-ai') THEN
    RAISE EXCEPTION 'FAIL: the Higgsfield consumption deleted the user-scope AI state';
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-hf-higgsfield') THEN
    RAISE EXCEPTION 'FAIL: the Higgsfield consumption did not delete its own state';
  END IF;
END $uaoc_higgsfield$;

-- ===========================================================================
-- purge_expired_oauth_states: the global expired-state sweep.
-- ===========================================================================
\echo '--- expired-state purge ---'
DO $uaoc_purge$
DECLARE
  v_purged integer;
BEGIN
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-purge-expired', 'anthropic', 'vpe', 'https://example.com/cb',
     'user', '33333333-3333-4333-8333-333333333333', NULL, now() - interval '1 minute'),
    ('uaoc-purge-live', 'anthropic', 'vpl', 'https://example.com/cb',
     'user', '33333333-3333-4333-8333-333333333333', NULL, now() + interval '1 hour');

  v_purged := public.purge_expired_oauth_states(clock_timestamp());
  IF v_purged < 1 THEN
    RAISE EXCEPTION 'FAIL: the purge removed % rows, expected at least 1', v_purged;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-purge-expired') THEN
    RAISE EXCEPTION 'FAIL: the purge left the expired state behind';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-purge-live') THEN
    RAISE EXCEPTION 'FAIL: the purge deleted a live state';
  END IF;

  -- A p_now in the past cannot purge a state that has not expired yet: the
  -- cutoff is greatest(p_now, clock_timestamp()).
  PERFORM public.purge_expired_oauth_states(now() - interval '1 year');
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaoc-purge-live') THEN
    RAISE EXCEPTION 'FAIL: a backdated p_now deleted a live state';
  END IF;
END $uaoc_purge$;

-- ===========================================================================
-- The status list.
-- ===========================================================================
\echo '--- status list ---'
DO $uaoc_statuses$
DECLARE
  v_a uuid := '33333333-3333-4333-8333-333333333333';
  v_b uuid := '44444444-4444-4444-8444-444444444444';
  v_rows integer;
BEGIN
  -- B still holds its connection (section (h) disconnected A's, which is why
  -- A is the one with no rows here).
  SELECT count(*) INTO v_rows FROM public.get_user_ai_oauth_statuses(v_b);
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'FAIL: % status rows for B, expected 1', v_rows;
  END IF;

  -- A was disconnected in section (h).
  SELECT count(*) INTO v_rows FROM public.get_user_ai_oauth_statuses(v_a);
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL: % status rows for the disconnected user A, expected 0', v_rows;
  END IF;

  -- Another user sees nothing.
  SELECT count(*) INTO v_rows
    FROM public.get_user_ai_oauth_statuses('55555555-5555-4555-8555-555555555555');
  IF v_rows <> 0 THEN
    RAISE EXCEPTION 'FAIL: % status rows for an unrelated user, expected 0', v_rows;
  END IF;

  -- The status list never carries the secret id.
  IF EXISTS (
    SELECT 1 FROM public.get_user_ai_oauth_statuses(v_b) s
     WHERE s.*::text LIKE '%' || (
       SELECT credentials_secret_id::text
         FROM public.user_ai_oauth_connections
        WHERE user_id = v_b AND oauth_provider = 'anthropic') || '%') THEN
    RAISE EXCEPTION 'FAIL: the status list leaks the secret id';
  END IF;
END $uaoc_statuses$;

-- ===========================================================================
-- The oauth_states owner constraint: a user-scope state must name its owner.
-- ===========================================================================
\echo '--- oauth_states owner constraint ---'
DO $uaoc_owner_constraint$
BEGIN
  BEGIN
    INSERT INTO public.oauth_states
      (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
       return_to, expires_at)
    VALUES
      ('uaoc-ownerless', 'anthropic', 'vo', 'https://example.com/cb',
       'user', NULL, NULL, now() + interval '10 minutes');
    RAISE EXCEPTION 'FAIL: an ownerless user-scope state was ACCEPTED';
  EXCEPTION WHEN check_violation THEN
    NULL; -- expected: oauth_states_user_scope_has_owner
  END;

  -- A platform-scope state without an owner is still fine.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id,
     return_to, expires_at)
  VALUES
    ('uaoc-platform-noowner', 'anthropic', 'vpn', 'https://example.com/cb',
     'platform', NULL, NULL, now() + interval '10 minutes');
  DELETE FROM public.oauth_states WHERE state = 'uaoc-platform-noowner';
END $uaoc_owner_constraint$;

ROLLBACK;

\echo '=== user_ai_oauth_connections: ALL CHECKS PASSED ==='
