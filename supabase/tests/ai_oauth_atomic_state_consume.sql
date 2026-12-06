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
--   (c) PKCE atomic consume + save + post-lock expiry enforcement (inside a
--       self-rolling-back transaction so canonical rows are never mutated).
--   (d) Replay / wrong marker / wrong user returns false without creating or
--       updating any connection row or Vault secret.
--   (e) Device-code atomic consume + save: matching p_expected_code_verifier
--       updates existing Vault secret and voids active refresh_lease_token;
--       stale CAS nonce returns false.
--   (f) Two-session advisory-lock contention proof (dblink) using `'xai'` +
--       a dedicated temporary provider `'aoasc_race_xai'` so no canonical
--       provider/connection/Vault secret owned by another suite or dev DB is
--       ever deleted: proves real `Lock` wait_event_type contention AND both
--       overlapping commit orders (disconnect-holds-lock-first and
--       consume-holds-lock-first), asserting zero connection rows and zero
--       Vault secrets survive disconnect in either order.
--
--       (f) COMMITS its fixtures (the dblink sessions must see them) and it
--       disconnects the canonical 'xai' provider, so it runs ONLY against a
--       disposable harness database: a `current_database()` guard refuses any
--       other database BEFORE the setup, and the suite removes its own
--       leftovers before the precheck, so a failed run never blocks a rerun
--       (psql's ON_ERROR_STOP aborts the file before the end-of-file cleanup).
--       The cleanup is OWNERSHIP-SCOPED: it only removes the connections this
--       suite created (an 'aoasc-' account label) and their Vault secrets by
--       id, plus the ORPHANED fixture secrets whose content is EXACTLY one
--       of this suite's synthetic payloads. A canonical 'xai' connection or
--       'ai_oauth_xai' secret that belongs to somebody else is never deleted -
--       the precheck refuses the run instead.
--
--       The dblink sessions are bound to THIS server (host + port) and prove
--       their target BEFORE any mutation: the database name, the ownership
--       marker and a per-run guard token (public.aoasc_run_guard) that only
--       this run created.
--
--       A session-level advisory lock serializes the suite on its database:
--       a second invocation fails immediately instead of fighting over the
--       same fixtures.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== ai_oauth_atomic_state_consume: start ==='

-- ===========================================================================
-- THE GATES, BEFORE ANY FIXTURE
--
-- They run FIRST, so a database that holds somebody else's 'xai' state is
-- refused BEFORE this suite creates, consumes or disconnects anything.
-- ===========================================================================

-- THE DISPOSABLE-DATABASE GUARD.
--
-- This suite COMMITS its fixtures (the dblink sessions must see them) and it
-- disconnects the CANONICAL 'xai' provider through
-- public.delete_ai_oauth_connection('xai'). On a shared database that would
-- delete a real user's xai connection, so the suite refuses to run anywhere
-- except a disposable harness database - and it refuses BEFORE any setup, so
-- a shared database fails fast without a single row being touched.
--
-- The name rule is the repository-wide disposable naming contract:
-- ^[a-z][a-z0-9_]*_harness$ - a database that starts with a lowercase letter,
-- uses only [a-z0-9_] and ends in '_harness'.
--
-- The SAME contract is enforced on the other side of the door, so a database
-- that reaches this file can never be a shared one:
--   * scripts/db-harness.sh refuses to drop and create a HARNESS_DB_NAME that
--     does not follow it (the harness database is created and dropped there);
--   * the race runners require it too
--     (scripts/ci/test-meta-owned-analytics-races.py,
--      scripts/ci/test-instagram-capability-settlement-races.py).
--
-- AND the harness stamps an ownership MARKER on the database it creates:
--   comment on database "<name>" is 'postora_disposable_harness:<run id>';
-- A name alone is not proof - a shared database could be called
-- 'something_harness' - so the marker is checked too.
--
-- The marker pattern is ANCHORED with \A...\Z on purpose: in PostgreSQL's
-- POSIX regex '$' also matches BEFORE a trailing newline, so a comment of
-- 'postora_disposable_harness' || E'\n' would pass a '$' anchored pattern.
-- \A...\Z rejects it. The bare form (no run tag) is accepted too, so a
-- database stamped by hand can still run this suite.
--
-- The pattern is a DOLLAR-QUOTED literal, so the backslashes stay literal
-- whether standard_conforming_strings is on or off.
DO $aoasc_disposable_guard$
DECLARE
  v_db text := current_database();
  v_marker text;
BEGIN
  SELECT pg_catalog.shobj_description(d.oid, 'pg_database')
    INTO v_marker
    FROM pg_catalog.pg_database d
   WHERE d.datname = v_db;

  IF v_db !~ '^[a-z][a-z0-9_]*_harness$' THEN
    RAISE EXCEPTION
      'FAIL: ai_oauth_atomic_state_consume.sql commits fixtures and disconnects the canonical ''xai'' provider, so it may only run inside a fresh disposable database created by scripts/db-harness.sh. current_database() = % does not match the disposable naming contract ^[a-z][a-z0-9_]*_harness$', v_db;
  END IF;
  IF v_marker IS NULL OR v_marker !~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$ THEN
    RAISE EXCEPTION
      'FAIL: ai_oauth_atomic_state_consume.sql commits fixtures and disconnects the canonical ''xai'' provider, so it may only run inside a fresh disposable database created by scripts/db-harness.sh. current_database() = % is not marked ''postora_disposable_harness'' (marker: %)', v_db, coalesce(v_marker, '<none>');
  END IF;
END $aoasc_disposable_guard$;

-- SERIALIZE THE SUITE.
--
-- Two invocations of this file on the same database would fight over the same
-- fixtures: the temporary provider, the 'xai' connection, the guard table and
-- the Vault secrets. A session-level, NON-BLOCKING advisory lock makes the
-- second invocation fail loudly instead of corrupting the first one.
--
-- It is taken BEFORE any fixture is created, cleaned or read, and it is
-- released at the very end. The lock is session-level (not transaction-level),
-- so it survives the commits this file makes.
DO $aoasc_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('ai_oauth_atomic_state_consume_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another ai_oauth_atomic_state_consume.sql invocation is already active on this database';
  END IF;
END $aoasc_suite_lock$;

-- THE SHARED CLEANUP.
--
-- ONE function for the preflight AND the final cleanup, so the two can never
-- drift apart: whatever this suite leaves behind is removed exactly the same
-- way before the run and after it.
--
-- SCOPE: only rows THIS suite owns.
--   * the connections it creates carry an 'aoasc-' account label, and their
--     Vault secrets are removed by the id of the secret that connection points
--     at;
--   * an ORPHANED fixture secret (no connection row left, and its content is
--     EXACTLY one of the synthetic payloads this suite stores) is a leftover
--     of a disconnect that removed the connection row but not the secret. It
--     is recovered by an EXACT payload match - never by a substring - so a
--     real 'ai_oauth_xai' secret is never deleted here;
--   * the 'aoasc-%' state rows, the temporary provider, the per-run guard
--     table and the test helper functions go too.
--
-- A canonical 'xai' connection or 'ai_oauth_xai' secret that belongs to
-- somebody else is NEVER deleted here - the precheck refuses the run instead,
-- loudly, without touching it.
--
-- ORDER: the connections first, then their Vault secrets, then the temporary
-- provider. The connections reference ai_providers.provider_code, so the
-- provider row cannot go before them - deleting it first would abort the
-- whole cleanup on the foreign key and leave the leftovers behind.
CREATE OR REPLACE FUNCTION pg_temp.aoasc_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  v_secret_ids uuid[];
BEGIN
  DROP FUNCTION IF EXISTS public.aoasc_test_run_disconnect();
  DROP FUNCTION IF EXISTS public.aoasc_test_wait_advisory_contender(text, text);
  DROP FUNCTION IF EXISTS public.aoasc_test_wait_row_lock_contender(text);
  DROP FUNCTION IF EXISTS public.aoasc_test_assert_target(uuid);

  SELECT COALESCE(array_agg(credentials_secret_id), '{}'::uuid[])
    INTO v_secret_ids
    FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = 'xai'
     AND account_label LIKE 'aoasc-%';

  DELETE FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = 'xai'
     AND account_label LIKE 'aoasc-%';

  IF to_regclass('vault.secrets') IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = ANY(v_secret_ids);
  END IF;

  -- ORPHANED FIXTURE SECRETS, matched BYTE-EXACTLY.
  --
  -- The RPC stores the credentials as p_credentials::text, so the stored
  -- bytes are the CANONICAL jsonb text of the payload. The list below is the
  -- complete set of payloads this suite stores, each written as
  -- '...'::jsonb::text so the comparison is against the very same canonical
  -- form the RPC writes. The stored secret is compared as TEXT: it is never
  -- parsed, never normalized and never matched by a substring, so a real
  -- 'ai_oauth_xai' secret - or one that merely mentions 'aoasc-' in an
  -- unknown field - is never deleted here.
  IF to_regclass('vault.secrets') IS NOT NULL
     AND to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    DELETE FROM vault.secrets s
     WHERE s.name = 'ai_oauth_xai'
       AND NOT EXISTS (
         SELECT 1 FROM public.ai_provider_oauth_connections c
          WHERE c.credentials_secret_id = s.id
       )
       AND EXISTS (
         SELECT 1 FROM vault.decrypted_secrets ds
          WHERE ds.id = s.id
            AND ds.decrypted_secret IN (
              '{"access":"aoasc-a-exp","refresh":"aoasc-r-exp","expires":50}'::jsonb::text,
              '{"access":"aoasc-a1","refresh":"aoasc-r1","expires":100}'::jsonb::text,
              '{"access":"aoasc-a2","refresh":"aoasc-r2","expires":200}'::jsonb::text,
              '{"access":"aoasc-a3","refresh":"aoasc-r3","expires":300}'::jsonb::text,
              '{"access":"aoasc-a-stale","refresh":"aoasc-r-stale","expires":400}'::jsonb::text,
              '{"access":"aoasc-a-exp-lease","refresh":"aoasc-r-exp-lease","expires":400}'::jsonb::text,
              '{"access":"aoasc-a-dev","refresh":"aoasc-r-dev","expires":500}'::jsonb::text,
              '{"access":"aoasc-x","refresh":"aoasc-late","expires":1}'::jsonb::text,
              '{"access":"aoasc-a-race","refresh":"aoasc-r-race","expires":999}'::jsonb::text,
              '{"access":"aoasc-a-rl","refresh":"aoasc-r-rl","expires":999}'::jsonb::text
            )
       );
  END IF;

  DELETE FROM public.oauth_states WHERE state LIKE 'aoasc-%';
  DELETE FROM public.ai_providers WHERE provider_code = 'aoasc_race_xai';

  DROP TABLE IF EXISTS public.aoasc_run_guard;
END $fn$;

-- THE LEFTOVER CLEANUP (before the run).
--
-- The contention fixtures are COMMITTED, and psql's ON_ERROR_STOP aborts the
-- whole file the moment an assertion fails, so the cleanup at the end of the
-- file never runs. The committed 'aoasc_race_xai' provider alone would then
-- make the NEXT run fail its own precheck, even after the original defect was
-- fixed. The suite therefore removes its OWN leftovers FIRST, before the
-- precheck: a failed run never blocks a rerun.
SELECT pg_temp.aoasc_cleanup_fixtures();

-- THE PRECHECK.
--
-- After the cleanup above, ANY remaining 'xai' connection, 'xai' platform
-- state row, 'ai_oauth_xai' Vault secret or 'aoasc_race_xai' provider belongs
-- to somebody else. The suite refuses to run rather than deleting it.
DO $aoasc_precheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai')
     OR EXISTS (SELECT 1 FROM public.oauth_states WHERE provider_code = 'xai' AND scope_kind = 'platform')
     OR EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'ai_oauth_xai')
     OR EXISTS (SELECT 1 FROM public.ai_providers WHERE provider_code = 'aoasc_race_xai') THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing xai / aoasc_race_xai fixture row';
  END IF;
END $aoasc_precheck$;

-- ===========================================================================
-- (a) Privilege surface + rollout compatibility
-- ===========================================================================
\echo '--- (a) privilege surface: service_role only ---'
DO $aoasc_privs$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'consume_state_and_save_ai_oauth_credentials(text,text,text,uuid,text,text,jsonb,text,timestamptz,timestamptz)',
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
-- (b)-(e) Single-transaction rolled-back lifecycle (touches zero committed rows)
-- ===========================================================================
\echo '--- (b)-(e) validation, expiry, replay, and refresh-lease fencing (ROLLBACK) ---'
BEGIN;
DO $aoasc_tx_lifecycle$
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
  -- Parameter validation
  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      'aoasc-1', 'xai', 'aoasc_tx_prov', v_user, NULL, NULL,
      '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: omitting both expected_return_to and expected_code_verifier was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  BEGIN
    PERFORM public.consume_state_and_save_ai_oauth_credentials(
      '', 'xai', 'aoasc_tx_prov', v_user, 'm', NULL,
      '{"access":"a"}'::jsonb, NULL, now()
    );
    RAISE EXCEPTION 'FAIL: empty p_state was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'supabase_vault')
    INTO v_present;
  IF NOT v_present THEN
    RAISE NOTICE 'vault absent: skipping Vault assertions';
    RETURN;
  END IF;

  INSERT INTO public.ai_providers
    (provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
  VALUES
    ('aoasc_tx_prov', 'AOASC Tx Provider', 'https://api.x.ai/v1', 'XAI_API_KEY', 'openai', true, false);

  -- A no-op in a clean database: the precheck above already proved that no
  -- canonical 'xai' connection exists. It stays (inside this rolled-back
  -- transaction) so the assertions below read an empty connection table.
  DELETE FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai';

  -- Expired state row is refused and purged inside the locked RPC
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-expired-1', 'xai', 'v-exp', 'https://example.com/cb',
     'platform', v_user, v_marker, clock_timestamp() - interval '1 second');

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-expired-1', 'xai', 'aoasc_tx_prov', v_user,
    v_marker, NULL,
    '{"access":"aoasc-a-exp","refresh":"aoasc-r-exp","expires":50}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: expired oauth_states row was ACCEPTED (got %)', v_saved;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-expired-1') THEN
    RAISE EXCEPTION 'FAIL: expired oauth_states row was not purged on refusal';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai') THEN
    RAISE EXCEPTION 'FAIL: expired consume created connection row';
  END IF;

  -- Valid PKCE claimed state -> atomic consume + credential save
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-pkce-1', 'xai', 'v1', 'https://example.com/cb',
     'platform', v_user, v_marker, clock_timestamp() + interval '5 minutes');

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-pkce-1', 'xai', 'aoasc_tx_prov', v_user,
    v_marker, NULL,
    '{"access":"aoasc-a1","refresh":"aoasc-r1","expires":100}'::jsonb,
    'aoasc-acct-1', now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: valid PKCE consume returned %, expected true', v_saved;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-pkce-1') THEN
    RAISE EXCEPTION 'FAIL: consumed PKCE oauth_states row still exists';
  END IF;
  v_creds := public.get_ai_oauth_credentials('xai');
  IF v_creds->>'refresh' IS DISTINCT FROM 'aoasc-r1' OR v_creds->>'status' IS DISTINCT FROM 'connected' THEN
    RAISE EXCEPTION 'FAIL: saved PKCE credentials read back as %', v_creds;
  END IF;

  -- Replay on consumed state returns false without mutating stored credentials
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-pkce-1', 'xai', 'aoasc_tx_prov', v_user,
    v_marker, NULL,
    '{"access":"aoasc-a2","refresh":"aoasc-r2","expires":200}'::jsonb,
    'aoasc-acct-replay', now() + interval '2 hours'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: replay on consumed state returned %, expected false', v_saved;
  END IF;
  v_creds := public.get_ai_oauth_credentials('xai');
  IF v_creds->>'refresh' IS DISTINCT FROM 'aoasc-r1' THEN
    RAISE EXCEPTION 'FAIL: refused replay mutated stored refresh token to %', v_creds->>'refresh';
  END IF;

  -- Unclaimed PKCE row (return_to IS NULL) and wrong-user attempts are refused
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-unclaimed', 'xai', 'v2', 'https://example.com/cb',
     'platform', v_user, NULL, clock_timestamp() + interval '5 minutes');
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-unclaimed', 'xai', 'aoasc_tx_prov', v_user,
    v_marker, NULL,
    '{"access":"aoasc-a3","refresh":"aoasc-r3","expires":300}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false OR NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-unclaimed') THEN
    RAISE EXCEPTION 'FAIL: unclaimed row was consumed or deleted';
  END IF;

  UPDATE public.oauth_states SET return_to = v_marker WHERE state = 'aoasc-unclaimed';
  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-unclaimed', 'xai', 'aoasc_tx_prov', v_other_user,
    v_marker, NULL,
    '{"access":"aoasc-a3","refresh":"aoasc-r3","expires":300}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: wrong user consumed another admin state';
  END IF;

  -- Device-code CAS verification + clearing refresh lease on login completion
  -- Use the deployed 2-arg overload claim_ai_oauth_refresh(text, int).
  v_lease := public.claim_ai_oauth_refresh('xai', 60);
  IF v_lease IS NULL THEN
    RAISE EXCEPTION 'FAIL: expected refresh lease to be claimed';
  END IF;

  -- The successful device fixture carries a LIVE persisted work lease, so the
  -- success path really exercises "a leased row may still store credentials".
  -- The expired-lease fixture below stays the negative control for the same
  -- column: without a live case, a regression that refused every leased row
  -- would still pass this suite.
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-dev-1', 'xai', 'cas-good', 'https://example.com/device',
     'platform', v_user,
     jsonb_build_object(
       'kind', 'device_code',
       'leaseUntilMs', (floor(extract(epoch FROM clock_timestamp() + interval '5 minutes') * 1000))::bigint
     )::text,
     clock_timestamp() + interval '5 minutes');

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-dev-1', 'xai', 'aoasc_tx_prov', v_user,
    NULL, 'cas-stale',
    '{"access":"aoasc-a-stale","refresh":"aoasc-r-stale","expires":400}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: stale CAS nonce returned %, expected false', v_saved;
  END IF;

  -- Expired bounded leaseUntilMs (while expires_at is still live) refuses save AND leaves row for retry
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-dev-lease-exp', 'xai', 'cas-lease', 'https://example.com/device',
     'platform', v_user,
     jsonb_build_object(
       'kind', 'device_code',
       'leaseUntilMs', (floor(extract(epoch FROM clock_timestamp() - interval '5 seconds') * 1000))::bigint
     )::text,
     clock_timestamp() + interval '10 minutes');

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-dev-lease-exp', 'xai', 'aoasc_tx_prov', v_user,
    NULL, 'cas-lease',
    '{"access":"aoasc-a-exp-lease","refresh":"aoasc-r-exp-lease","expires":400}'::jsonb,
    NULL, now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: expired device leaseUntilMs returned %, expected false', v_saved;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-dev-lease-exp') THEN
    RAISE EXCEPTION 'FAIL: expired leaseUntilMs deleted still-valid oauth_states row instead of leaving it for retry';
  END IF;
  DELETE FROM public.oauth_states WHERE state = 'aoasc-dev-lease-exp';

  v_saved := public.consume_state_and_save_ai_oauth_credentials(
    'aoasc-dev-1', 'xai', 'aoasc_tx_prov', v_user,
    NULL, 'cas-good',
    '{"access":"aoasc-a-dev","refresh":"aoasc-r-dev","expires":500}'::jsonb,
    'aoasc-dev-acct', now() + interval '1 hour'
  );
  IF v_saved IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: matching CAS nonce returned %, expected true', v_saved;
  END IF;
  IF public.complete_ai_oauth_refresh('xai', v_lease, '{"access":"aoasc-x","refresh":"aoasc-late","expires":1}'::jsonb, now()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: atomic login save did not void in-flight refresh lease';
  END IF;
  v_creds := public.get_ai_oauth_credentials('xai');
  IF v_creds->>'refresh' IS DISTINCT FROM 'aoasc-r-dev' THEN
    RAISE EXCEPTION 'FAIL: expected aoasc-r-dev after device save, got %', v_creds->>'refresh';
  END IF;

  -- Disconnect deletes platform oauth_states for target provider only, plus connection + Vault secret
  INSERT INTO public.oauth_states
    (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
  VALUES
    ('aoasc-other-prov', 'openrouter', 'v-or', 'https://example.com/cb',
     'platform', v_user, v_marker, clock_timestamp() + interval '5 minutes'),
    ('aoasc-user-scope', 'xai', 'v-user', 'https://example.com/cb',
     'user', v_user, NULL, clock_timestamp() + interval '5 minutes');

  SELECT credentials_secret_id INTO STRICT v_secret
    FROM public.ai_provider_oauth_connections
   WHERE oauth_provider = 'xai';

  PERFORM public.delete_ai_oauth_connection('xai');

  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-unclaimed') THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection left platform oauth_states row for xai';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-other-prov')
     OR NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-user-scope') THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection deleted out-of-scope oauth_states rows';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai')
     OR EXISTS (SELECT 1 FROM vault.secrets WHERE id = v_secret) THEN
    RAISE EXCEPTION 'FAIL: delete_ai_oauth_connection left connection or Vault secret';
  END IF;
END $aoasc_tx_lifecycle$;
ROLLBACK;

-- ===========================================================================
-- (f) Two-session advisory-lock contention & disconnect serialization (dblink)
-- ===========================================================================
\echo '--- (f) two-session advisory-lock contention (both lock orders) ---'
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

INSERT INTO public.ai_providers
  (provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
VALUES
  ('aoasc_race_xai', 'AOASC Race XAI', 'https://api.x.ai/v1', 'XAI_API_KEY', 'openai', true, false);

CREATE FUNCTION public.aoasc_test_run_disconnect() RETURNS boolean
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
  PERFORM public.delete_ai_oauth_connection('xai');
  RETURN true;
END $fn$;

CREATE FUNCTION public.aoasc_test_wait_advisory_contender(p_holder_app text, p_contender_app text) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  i integer;
BEGIN
  FOR i IN 1..300 LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_stat_activity AS c
        JOIN pg_stat_activity AS h
          ON h.application_name = p_holder_app
        JOIN pg_locks AS cl
          ON cl.pid = c.pid
         AND cl.locktype = 'advisory'
         AND NOT cl.granted
        JOIN pg_locks AS hl
          ON hl.pid = h.pid
         AND hl.locktype = 'advisory'
         AND hl.granted
         AND hl.database IS NOT DISTINCT FROM cl.database
         AND hl.classid = cl.classid
         AND hl.objid = cl.objid
         AND hl.objsubid = cl.objsubid
       WHERE c.application_name = p_contender_app
         AND c.wait_event_type = 'Lock'
         AND c.wait_event = 'advisory'
    ) THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.01);
  END LOOP;
  RAISE EXCEPTION 'FAIL: contender session % never blocked on advisory lock held by %', p_contender_app, p_holder_app;
END $fn$;

REVOKE ALL ON FUNCTION
  public.aoasc_test_run_disconnect(),
  public.aoasc_test_wait_advisory_contender(text, text)
FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.aoasc_test_wait_row_lock_contender(p_contender_app text) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  i integer;
BEGIN
  FOR i IN 1..300 LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_stat_activity AS c
       WHERE c.application_name = p_contender_app
         AND c.wait_event_type = 'Lock'
    ) THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.01);
  END LOOP;
  RAISE EXCEPTION 'FAIL: row-lock contender % never blocked on Lock', p_contender_app;
END $fn$;

REVOKE ALL ON FUNCTION public.aoasc_test_wait_row_lock_contender(text)
  FROM PUBLIC, anon, authenticated, service_role;

-- THE PER-RUN GUARD.
--
-- The dblink sessions are SEPARATE connections: before they touch anything,
-- they prove that they are attached to THIS run's disposable database. The
-- proof is a token row that only this run created, committed so the other
-- sessions can see it.
CREATE TABLE IF NOT EXISTS public.aoasc_run_guard(run_id uuid PRIMARY KEY);
INSERT INTO public.aoasc_run_guard(run_id) VALUES (gen_random_uuid());
-- The token lives ONLY in the main session; the dblink calls receive it
-- explicitly, through format(...).
CREATE TEMP TABLE aoasc_expected_run(run_id uuid);
INSERT INTO aoasc_expected_run(run_id) SELECT run_id FROM public.aoasc_run_guard;

-- THE TARGET ASSERTION the dblink sessions run.
--
-- It only READS: the database name, the ownership marker and the guard
-- token. It takes no advisory lock and no row lock that the contention
-- proofs depend on, so it can run BEFORE them without changing the lock
-- order or the observed waits.
CREATE FUNCTION public.aoasc_test_assert_target(p_run_id uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  v_db text := current_database();
  v_marker text;
BEGIN
  IF v_db !~ '^[a-z][a-z0-9_]*_harness$' THEN
    RAISE EXCEPTION 'FAIL: the dblink session is attached to % , which is not a disposable harness database', v_db;
  END IF;
  SELECT coalesce(pg_catalog.shobj_description(d.oid, 'pg_database'), '<unmarked>')
    INTO v_marker
    FROM pg_catalog.pg_database d
   WHERE d.datname = v_db;
  -- \A...\Z, not $: PostgreSQL's POSIX regex '$' also matches BEFORE a
  -- trailing newline, so a marker with a trailing newline would pass a '$'
  -- anchored pattern. The pattern is a DOLLAR-QUOTED literal, so the
  -- backslashes stay literal whether standard_conforming_strings is on or
  -- off.
  IF v_marker IS NULL OR v_marker !~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$ THEN
    RAISE EXCEPTION 'FAIL: the dblink session is attached to % , which is not marked ''postora_disposable_harness''', v_db;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.aoasc_run_guard WHERE run_id = p_run_id) THEN
    RAISE EXCEPTION 'FAIL: the dblink session is attached to % , which does not carry this run''s guard token', v_db;
  END IF;
  RETURN true;
END $fn$;

REVOKE ALL ON FUNCTION public.aoasc_test_assert_target(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- THE SESSION NAMES OF THIS RUN.
--
-- The dblink sessions are SEPARATE backends. When the harness has to stop
-- this file (an interrupt, a lost lock), it finds its backends by their
-- application name - so the sessions this file opens are NAMED AFTER the
-- session that runs it, and the harness finds them with the same prefix.
--
-- The names are DERIVED from the application name of the calling session:
--   * a harness run ('dbh_...') -> '<name>_s1' and '<name>_s2';
--   * a standalone run (no application name) -> the fixed names below.
--
-- The base is cut at 58 characters so the suffix always fits inside
-- PostgreSQL's 63-byte application name limit (NAMEDATALEN - 1).
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s1'
         ELSE 'postora_aoasc_sess_1'
       END AS aoasc_sess1_app \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s2'
         ELSE 'postora_aoasc_sess_2'
       END AS aoasc_sess2_app \gset

-- THE DBLINK SESSIONS.
--
-- The connection string binds BOTH the port and the host explicitly. A
-- dblink session that falls back to the default socket or the default port
-- could attach to a DIFFERENT server than the one running this suite - and
-- that server would happily accept a disconnect of a canonical 'xai'
-- provider.
SELECT extensions.dblink_connect(
  'aoasc_sess_1',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'aoasc_sess1_app'
);
SELECT extensions.dblink_connect(
  'aoasc_sess_2',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'aoasc_sess2_app'
);

-- BEFORE ANY MUTATION: both sessions prove they are attached to THIS run's
-- disposable database.
SELECT * FROM extensions.dblink(
  'aoasc_sess_1',
  format($q$SELECT public.aoasc_test_assert_target('%s'::uuid)$q$, (SELECT run_id::text FROM aoasc_expected_run))
) AS aoasc_sess_1_guard(ok boolean);
SELECT * FROM extensions.dblink(
  'aoasc_sess_2',
  format($q$SELECT public.aoasc_test_assert_target('%s'::uuid)$q$, (SELECT run_id::text FROM aoasc_expected_run))
) AS aoasc_sess_2_guard(ok boolean);

-- Order 1: disconnect acquires the provider advisory lock in an explicit open transaction
-- while consume contends on that exact advisory lock (verified via pg_locks). Only after
-- the advisory lock wait is confirmed does sess_1 commit; consume then unblocks, sees no
-- state row, returns false, and leaves zero connection/Vault rows.
INSERT INTO public.oauth_states
  (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
VALUES
  ('aoasc-race-order-1', 'xai', 'v-r1', 'https://example.com/cb',
   'platform', '0e5eeee1-0000-4000-8000-000000000001'::uuid,
   '{"kind":"pkce","exchanging":true}', clock_timestamp() + interval '5 minutes');

SELECT extensions.dblink_exec('aoasc_sess_1', 'BEGIN');
SELECT extensions.dblink_exec(
  'aoasc_sess_1',
  format(
    $q$DO $$ BEGIN PERFORM public.aoasc_test_assert_target('%s'::uuid); PERFORM public.delete_ai_oauth_connection('xai'); END $$ $q$,
    (SELECT run_id::text FROM aoasc_expected_run)
  )
);
SELECT extensions.dblink_send_query(
  'aoasc_sess_2',
  format(
    $q$WITH guard AS MATERIALIZED (
           SELECT public.aoasc_test_assert_target('%s'::uuid) AS ok
         )
       SELECT public.consume_state_and_save_ai_oauth_credentials(
         'aoasc-race-order-1', 'xai', 'aoasc_race_xai',
         '0e5eeee1-0000-4000-8000-000000000001'::uuid,
         '{"kind":"pkce","exchanging":true}', NULL,
         '{"access":"aoasc-a-race","refresh":"aoasc-r-race","expires":999}'::jsonb,
         'aoasc-race-acct', now() + interval '1 hour', clock_timestamp()
       ) FROM guard$q$,
    (SELECT run_id::text FROM aoasc_expected_run)
  )
);
SELECT public.aoasc_test_wait_advisory_contender(:'aoasc_sess1_app', :'aoasc_sess2_app');
SELECT extensions.dblink_exec('aoasc_sess_1', 'COMMIT');

CREATE TEMP TABLE aoasc_order1_results(step text, ok boolean);
INSERT INTO aoasc_order1_results
  SELECT 'consume', c.ok FROM extensions.dblink_get_result('aoasc_sess_2') AS c(ok boolean);
SELECT * FROM extensions.dblink_get_result('aoasc_sess_2') AS drained(ok boolean);

DO $aoasc_assert_order1$
DECLARE
  v_consume_ok boolean;
BEGIN
  SELECT ok INTO STRICT v_consume_ok FROM aoasc_order1_results WHERE step = 'consume';
  IF v_consume_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Order 1 consume after disconnect returned %, expected false', v_consume_ok;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-race-order-1') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left oauth_states row behind';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left connection row behind after disconnect';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'ai_oauth_xai') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left Vault secret behind after disconnect';
  END IF;
END $aoasc_assert_order1$;
DROP TABLE aoasc_order1_results;

-- Order 2: consume acquires the provider advisory lock in an explicit open transaction
-- (consuming state + writing Vault/connection) while disconnect contends on that exact
-- advisory lock (verified via pg_locks). Only after contention is confirmed does sess_1
-- commit; disconnect then unblocks and removes the newly created connection + Vault secret.
INSERT INTO public.oauth_states
  (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
VALUES
  ('aoasc-race-order-2', 'xai', 'v-r2', 'https://example.com/cb',
   'platform', '0e5eeee1-0000-4000-8000-000000000001'::uuid,
   '{"kind":"pkce","exchanging":true}', clock_timestamp() + interval '5 minutes');

SELECT extensions.dblink_exec('aoasc_sess_1', 'BEGIN');
CREATE TEMP TABLE aoasc_order2_results(step text, ok boolean);
INSERT INTO aoasc_order2_results
  SELECT 'consume', c.ok
    FROM extensions.dblink(
      'aoasc_sess_1',
      format(
        $q$WITH guard AS MATERIALIZED (
               SELECT public.aoasc_test_assert_target('%s'::uuid) AS ok
             )
           SELECT public.consume_state_and_save_ai_oauth_credentials(
             'aoasc-race-order-2', 'xai', 'aoasc_race_xai',
             '0e5eeee1-0000-4000-8000-000000000001'::uuid,
             '{"kind":"pkce","exchanging":true}', NULL,
             '{"access":"aoasc-a-race","refresh":"aoasc-r-race","expires":999}'::jsonb,
             'aoasc-race-acct', now() + interval '1 hour', clock_timestamp()
           ) FROM guard$q$,
        (SELECT run_id::text FROM aoasc_expected_run)
      )
    ) AS c(ok boolean);

SELECT extensions.dblink_send_query('aoasc_sess_2', 'SELECT public.aoasc_test_run_disconnect()');
SELECT public.aoasc_test_wait_advisory_contender(:'aoasc_sess1_app', :'aoasc_sess2_app');
SELECT extensions.dblink_exec('aoasc_sess_1', 'COMMIT');

INSERT INTO aoasc_order2_results
  SELECT 'disconnect', d.ok FROM extensions.dblink_get_result('aoasc_sess_2') AS d(ok boolean);
SELECT * FROM extensions.dblink_get_result('aoasc_sess_2') AS drained(ok boolean);

DO $aoasc_assert_order2$
DECLARE
  v_consume_ok boolean;
  v_disconnect_ok boolean;
BEGIN
  SELECT ok INTO STRICT v_consume_ok FROM aoasc_order2_results WHERE step = 'consume';
  SELECT ok INTO STRICT v_disconnect_ok FROM aoasc_order2_results WHERE step = 'disconnect';
  IF v_consume_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Order 2 first consume returned %, expected true', v_consume_ok;
  END IF;
  IF v_disconnect_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Order 2 contending disconnect returned %, expected true', v_disconnect_ok;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-race-order-2') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left oauth_states row behind';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left connection row behind after contending disconnect finished';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'ai_oauth_xai') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left Vault secret behind after contending disconnect finished';
  END IF;
END $aoasc_assert_order2$;
DROP TABLE aoasc_order2_results;

-- Order 3: row-lock contention while leaseUntilMs expires before row unlock.
-- sess_1 locks the oauth_states row, sess_2 calls
-- consume_state_and_save_ai_oauth_credentials passing p_now BEFORE leaseUntilMs and
-- blocks on that row lock. The lease starts WIDE, so the contention is proven while
-- the lease is still genuinely live no matter how slow the runner is; only then does
-- sess_1 shrink the lease to a short window from inside the lock it already holds,
-- wait until that window really elapsed, and COMMIT. READ COMMITTED makes sess_2
-- re-read the committed row, so consume samples its cutoff AFTER the row lock,
-- refuses with false, and keeps the row.
INSERT INTO public.oauth_states
  (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
VALUES
  ('aoasc-row-lock-wait', 'xai', 'cas-rowlock', 'https://example.com/device',
   'platform', '0e5eeee1-0000-4000-8000-000000000001'::uuid,
   jsonb_build_object(
     'kind', 'device_code',
     'leaseUntilMs', (floor(extract(epoch FROM clock_timestamp() + interval '60 seconds') * 1000))::bigint
   )::text,
   clock_timestamp() + interval '10 minutes');

SELECT extensions.dblink_exec('aoasc_sess_1', 'BEGIN');
SELECT * FROM extensions.dblink(
  'aoasc_sess_1',
  $q$SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-row-lock-wait' FOR UPDATE$q$
) AS locked(one integer);

SELECT extensions.dblink_send_query(
  'aoasc_sess_2',
  format(
    $q$WITH guard AS MATERIALIZED (
           SELECT public.aoasc_test_assert_target('%s'::uuid) AS ok
         )
       SELECT public.consume_state_and_save_ai_oauth_credentials(
         'aoasc-row-lock-wait', 'xai', 'aoasc_race_xai',
         '0e5eeee1-0000-4000-8000-000000000001'::uuid,
         NULL, 'cas-rowlock',
         '{"access":"aoasc-a-rl","refresh":"aoasc-r-rl","expires":999}'::jsonb,
         'aoasc-rl-acct', now() + interval '1 hour', clock_timestamp()
       ) FROM guard$q$,
    (SELECT run_id::text FROM aoasc_expected_run)
  )
);
SELECT public.aoasc_test_wait_row_lock_contender(:'aoasc_sess2_app');

-- The contended consume must have been blocked while its lease was STILL live, otherwise
-- the refusal below would prove nothing about sampling the cutoff after the row lock.
DO $aoasc_order3_lease_live$
DECLARE
  v_lease_until_ms bigint;
  v_now_ms bigint;
BEGIN
  SELECT (return_to::jsonb->>'leaseUntilMs')::bigint
    INTO STRICT v_lease_until_ms
    FROM public.oauth_states
   WHERE state = 'aoasc-row-lock-wait';

  v_now_ms := (floor(extract(epoch FROM clock_timestamp()) * 1000))::bigint;
  IF v_now_ms >= v_lease_until_ms THEN
    RAISE EXCEPTION 'FAIL: Order 3 leaseUntilMs % was already expired at % while sess_2 waited on the row lock',
      v_lease_until_ms, v_now_ms;
  END IF;
END $aoasc_order3_lease_live$;

-- Shrink the lease from inside the lock holder, so the expiry is deterministic no matter
-- how slow the runner was before the contention was proven. The new deadline is read
-- back from sess_1 itself: the main session still sees the pre-UPDATE version until
-- sess_1 commits.
CREATE TEMP TABLE aoasc_order3_lease(lease_until_ms bigint);
INSERT INTO aoasc_order3_lease
  SELECT l.lease_until_ms
    FROM extensions.dblink(
      'aoasc_sess_1',
      $q$UPDATE public.oauth_states
          SET return_to = jsonb_build_object(
                'kind', 'device_code',
                'leaseUntilMs', (floor(extract(epoch FROM clock_timestamp() + interval '150 milliseconds') * 1000))::bigint
              )::text
        WHERE state = 'aoasc-row-lock-wait'
        RETURNING (return_to::jsonb->>'leaseUntilMs')::bigint$q$
    ) AS l(lease_until_ms bigint);

-- Wait (bounded) until the shortened lease really elapsed before releasing the row lock,
-- so the post-lock cutoff sampled by consume is provably past leaseUntilMs.
DO $aoasc_order3_lease_expire$
DECLARE
  v_lease_until_ms bigint;
  v_now_ms bigint;
  v_attempts integer := 0;
BEGIN
  SELECT lease_until_ms INTO STRICT v_lease_until_ms FROM aoasc_order3_lease;

  LOOP
    v_now_ms := (floor(extract(epoch FROM clock_timestamp()) * 1000))::bigint;
    EXIT WHEN v_now_ms > v_lease_until_ms + 50;
    v_attempts := v_attempts + 1;
    IF v_attempts > 200 THEN
      RAISE EXCEPTION 'FAIL: Order 3 leaseUntilMs % never expired (now %)', v_lease_until_ms, v_now_ms;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
END $aoasc_order3_lease_expire$;

-- COMMIT (not ROLLBACK): the shortened lease must be the version sess_2 re-reads after
-- the row lock is released, otherwise the refusal below would not be about the lease.
SELECT extensions.dblink_exec('aoasc_sess_1', 'COMMIT');

CREATE TEMP TABLE aoasc_order3_results(ok boolean);
INSERT INTO aoasc_order3_results
  SELECT c.ok FROM extensions.dblink_get_result('aoasc_sess_2') AS c(ok boolean);
SELECT * FROM extensions.dblink_get_result('aoasc_sess_2') AS drained(ok boolean);

DO $aoasc_assert_order3$
DECLARE
  v_ok boolean;
BEGIN
  SELECT ok INTO STRICT v_ok FROM aoasc_order3_results;
  IF v_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Order 3 post-lock expired lease returned %, expected false', v_ok;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'aoasc-row-lock-wait') THEN
    RAISE EXCEPTION 'FAIL: Order 3 deleted still-valid oauth_states row when only leaseUntilMs expired';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_provider_oauth_connections WHERE oauth_provider = 'xai') THEN
    RAISE EXCEPTION 'FAIL: Order 3 created connection row despite expired leaseUntilMs';
  END IF;
END $aoasc_assert_order3$;
DROP TABLE aoasc_order3_results;
DROP TABLE aoasc_order3_lease;
DELETE FROM public.oauth_states WHERE state = 'aoasc-row-lock-wait';

SELECT extensions.dblink_disconnect('aoasc_sess_1');
SELECT extensions.dblink_disconnect('aoasc_sess_2');

-- Leave nothing behind - but only what THIS suite owns. The SAME shared
-- cleanup function the preflight used, so the two can never drift apart.
SELECT pg_temp.aoasc_cleanup_fixtures();

-- RELEASE THE SUITE LOCK (and prove it was held).
DO $aoasc_suite_unlock$
DECLARE
  v_released boolean;
BEGIN
  v_released := pg_advisory_unlock(hashtext('ai_oauth_atomic_state_consume_suite'), 1);
  IF NOT v_released THEN
    RAISE EXCEPTION 'FAIL: the suite advisory lock was not held, so the lock accounting is broken';
  END IF;
END $aoasc_suite_unlock$;

\echo '=== ai_oauth_atomic_state_consume: ALL CHECKS PASSED ==='
