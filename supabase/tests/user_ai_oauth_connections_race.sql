-- ============================================================================
-- user_ai_oauth_connections_race.sql
--
-- The user-scope twin of ai_oauth_atomic_state_consume.sql.
--
-- WHAT IT PROVES: the pair advisory lock that
-- 20261208120000_user_ai_oauth_connections.sql takes around the disconnect and
-- around the login completion really serialises them, in BOTH commit orders,
-- and the end state is the same either way: no connection row, no Vault
-- secret, no pending state.
--
--   Order 1: disconnect holds the lock, the login completion contends on it.
--            The completion unblocks after the disconnect committed, finds no
--            state row and returns false. Nothing is left behind.
--   Order 2: the login completion holds the lock (it writes the Vault secret
--            and the connection row inside the lock), the disconnect contends
--            on it. The disconnect unblocks after the completion committed and
--            removes the connection and the secret. Nothing is left behind.
--
-- WHY IT IS A SEPARATE FILE and not part of user_ai_oauth_connections.sql:
-- this suite COMMITS its fixtures (two dblink sessions have to see them), so
-- it cannot roll back. It therefore owns its fixtures and removes exactly
-- those, before the run and after it, and it refuses to run against a
-- database that is not a disposable harness.
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== user_ai_oauth_connections_race: start ==='

-- ---------------------------------------------------------------------------
-- The disposable-database guard.
-- ---------------------------------------------------------------------------
-- The dblink sessions are SEPARATE backends. Before they touch anything they
-- prove they are attached to THIS run's disposable database: the database
-- name must look like a harness database AND carry this run's marker
-- comment. The marker is what stops a mis-pointed connection string from
-- touching a real database.
DO $uaocr_guard$
DECLARE
  v_db text := current_database();
  v_marker text;
BEGIN
  IF v_db !~ '^[a-z][a-z0-9_]*_harness$' THEN
    RAISE EXCEPTION 'FAIL: % is not a disposable harness database (name must match [a-z][a-z0-9_]*_harness)', v_db;
  END IF;
  SELECT coalesce(pg_catalog.shobj_description(d.oid, 'pg_database'), '<unmarked>')
    INTO v_marker
    FROM pg_catalog.pg_database d
   WHERE d.datname = v_db;
  -- \A...\Z, not $: PostgreSQL's POSIX regex '$' also matches BEFORE a
  -- trailing newline, so a marker with a trailing newline would pass a '$'
  -- anchored pattern. The pattern is a DOLLAR-QUOTED literal, so the
  -- backslashes stay literal whether standard_conforming_strings is on or off.
  IF v_marker IS NULL OR v_marker !~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$ THEN
    RAISE EXCEPTION 'FAIL: % is not marked ''postora_disposable_harness''', v_db;
  END IF;
END $uaocr_guard$;

-- ---------------------------------------------------------------------------
-- The suite lock: one invocation of this file at a time on this database.
-- ---------------------------------------------------------------------------
-- Session-level (not transaction-level), so it survives the commits this
-- file makes.
DO $uaocr_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('user_ai_oauth_connections_race_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another user_ai_oauth_connections_race.sql invocation is already active on this database';
  END IF;
END $uaocr_suite_lock$;

-- ---------------------------------------------------------------------------
-- THE SHARED CLEANUP.
-- ---------------------------------------------------------------------------
-- ONE function for the preflight AND the final cleanup, so the two can never
-- drift apart: whatever this suite leaves behind is removed exactly the same
-- way before the run and after it.
--
-- SCOPE: only rows THIS suite owns.
--   * the connections it creates carry a 'uaocr-' account label, and their
--     Vault secrets are removed by the id of the secret that connection points
--     at;
--   * an ORPHANED fixture secret (no connection row left, and its content is
--     EXACTLY one of the synthetic payloads this suite stores) is recovered by
--     an EXACT payload match - never by a substring;
--   * the 'uaocr-%' state rows, the per-run guard table and the test helper
--     functions go too.
--
-- A canonical connection or secret that belongs to somebody else is NEVER
-- deleted here - the precheck refuses the run instead, loudly.
CREATE OR REPLACE FUNCTION pg_temp.uaocr_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  v_secret_ids uuid[];
BEGIN
  DROP FUNCTION IF EXISTS public.uaocr_test_run_disconnect();
  DROP FUNCTION IF EXISTS public.uaocr_test_wait_advisory_contender(text, text);
  DROP FUNCTION IF EXISTS public.uaocr_test_assert_target(uuid);

  SELECT COALESCE(array_agg(credentials_secret_id), '{}'::uuid[])
    INTO v_secret_ids
    FROM public.user_ai_oauth_connections
   WHERE oauth_provider = 'anthropic'
     AND account_label LIKE 'uaocr-%';

  DELETE FROM public.user_ai_oauth_connections
   WHERE oauth_provider = 'anthropic'
     AND account_label LIKE 'uaocr-%';

  IF to_regclass('vault.secrets') IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = ANY(v_secret_ids);
  END IF;

  -- ORPHANED FIXTURE SECRETS, matched BYTE-EXACTLY. The stored secret is
  -- compared as TEXT: it is never parsed, never normalized and never matched
  -- by a substring, so a real secret is never deleted here.
  IF to_regclass('vault.secrets') IS NOT NULL
     AND to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    DELETE FROM vault.secrets s
     WHERE s.name LIKE 'user_ai_oauth:%:anthropic:%'
       AND NOT EXISTS (
         SELECT 1 FROM public.user_ai_oauth_connections c
          WHERE c.credentials_secret_id = s.id
       )
       AND EXISTS (
         SELECT 1 FROM vault.decrypted_secrets ds
          WHERE ds.id = s.id
            AND ds.decrypted_secret IN (
              '{"access":"uaocr-a-race","refresh":"uaocr-r-race","expires":999}'::jsonb::text,
              '{"access":"uaocr-a-order2","refresh":"uaocr-r-order2","expires":998}'::jsonb::text
            )
       );
  END IF;

  DELETE FROM public.oauth_states WHERE state LIKE 'uaocr-%';

  DROP TABLE IF EXISTS public.uaocr_run_guard;
END $fn$;

-- THE LEFTOVER CLEANUP (before the run).
--
-- The contention fixtures are COMMITTED, and psql's ON_ERROR_STOP aborts the
-- whole file the moment an assertion fails, so the cleanup at the end of the
-- file never runs. The suite therefore removes its OWN leftovers FIRST: a
-- failed run never blocks a rerun.
SELECT pg_temp.uaocr_cleanup_fixtures();

-- THE PRECHECK.
--
-- After the cleanup above, ANY remaining 'uaocr-%' state row, 'anthropic'
-- connection with a 'uaocr-' label, or user-scope 'anthropic' Vault secret
-- belongs to somebody else. The suite refuses to run rather than deleting it.
DO $uaocr_precheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state LIKE 'uaocr-%')
     OR EXISTS (
       SELECT 1 FROM public.user_ai_oauth_connections
        WHERE oauth_provider = 'anthropic' AND account_label LIKE 'uaocr-%')
     OR EXISTS (
       SELECT 1 FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%:anthropic:%') THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing uaocr fixture row';
  END IF;
END $uaocr_precheck$;

-- ---------------------------------------------------------------------------
-- The test user. It is created inside this transaction and the file ends
-- with a ROLLBACK for the non-contention parts; the committed parts use this
-- user, so it must exist in a COMMITTED state. It is removed by the cleanup
-- at the end of the file.
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('77777777-7777-4777-8777-777777777777', 'uaocr-user@example.invalid')
ON CONFLICT (id) DO NOTHING;

-- The helper functions the dblink sessions call.
CREATE FUNCTION public.uaocr_test_run_disconnect() RETURNS boolean
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
  PERFORM public.delete_user_ai_oauth_connection(
    '77777777-7777-4777-8777-777777777777'::uuid, 'anthropic');
  RETURN true;
END $fn$;

CREATE FUNCTION public.uaocr_test_wait_advisory_contender(p_holder_app text, p_contender_app text) RETURNS void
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

-- THE PER-RUN GUARD.
--
-- The dblink sessions are SEPARATE connections: before they touch anything,
-- they prove that they are attached to THIS run's disposable database. The
-- proof is a token row that only this run created, committed so the other
-- sessions can see it.
CREATE TABLE IF NOT EXISTS public.uaocr_run_guard(run_id uuid PRIMARY KEY);
INSERT INTO public.uaocr_run_guard(run_id) VALUES (gen_random_uuid());
-- The token lives ONLY in the main session; the dblink calls receive it
-- explicitly, through format(...).
CREATE TEMP TABLE uaocr_expected_run(run_id uuid);
INSERT INTO uaocr_expected_run(run_id) SELECT run_id FROM public.uaocr_run_guard;

-- THE TARGET ASSERTION the dblink sessions run.
--
-- It only READS: the database name, the ownership marker and the guard
-- token. It takes no advisory lock and no row lock that the contention
-- proofs depend on, so it can run BEFORE them without changing the lock
-- order or the observed waits.
CREATE FUNCTION public.uaocr_test_assert_target(p_run_id uuid) RETURNS boolean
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
  IF v_marker IS NULL OR v_marker !~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$ THEN
    RAISE EXCEPTION 'FAIL: the dblink session is attached to % , which is not marked ''postora_disposable_harness''', v_db;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.uaocr_run_guard WHERE run_id = p_run_id) THEN
    RAISE EXCEPTION 'FAIL: the dblink session is attached to % , which does not carry this run''s guard token', v_db;
  END IF;
  RETURN true;
END $fn$;

REVOKE ALL ON FUNCTION
  public.uaocr_test_run_disconnect(),
  public.uaocr_test_wait_advisory_contender(text, text),
  public.uaocr_test_assert_target(uuid)
FROM PUBLIC, anon, authenticated, service_role;

-- THE SESSION NAMES OF THIS RUN.
--
-- The dblink sessions are SEPARATE backends. When the harness has to stop
-- this file (an interrupt, a lost lock), it finds its backends by their
-- application name - so the sessions this file opens are NAMED AFTER the
-- session that runs it.
--
-- The base is cut at 58 characters so the suffix always fits inside
-- PostgreSQL's 63-byte application name limit (NAMEDATALEN - 1).
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s1'
         ELSE 'postora_uaocr_sess_1'
       END AS uaocr_sess1_app \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s2'
         ELSE 'postora_uaocr_sess_2'
       END AS uaocr_sess2_app \gset

-- THE DBLINK SESSIONS.
--
-- The connection string binds BOTH the port and the host explicitly. A
-- dblink session that falls back to the default socket or the default port
-- could attach to a DIFFERENT server than the one running this suite - and
-- that server would happily accept a disconnect of a real 'anthropic'
-- connection.
SELECT extensions.dblink_connect(
  'uaocr_sess_1',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'uaocr_sess1_app'
);
SELECT extensions.dblink_connect(
  'uaocr_sess_2',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'uaocr_sess2_app'
);

-- BEFORE ANY MUTATION: both sessions prove they are attached to THIS run's
-- disposable database.
SELECT * FROM extensions.dblink(
  'uaocr_sess_1',
  format($q$SELECT public.uaocr_test_assert_target('%s'::uuid)$q$, (SELECT run_id::text FROM uaocr_expected_run))
) AS uaocr_sess_1_guard(ok boolean);
SELECT * FROM extensions.dblink(
  'uaocr_sess_2',
  format($q$SELECT public.uaocr_test_assert_target('%s'::uuid)$q$, (SELECT run_id::text FROM uaocr_expected_run))
) AS uaocr_sess_2_guard(ok boolean);

-- ===========================================================================
-- Order 1: disconnect holds the pair advisory lock, the login completion
-- contends on that exact advisory lock (verified via pg_locks).
--
-- Only after the advisory lock wait is confirmed does sess_1 commit; the
-- completion then unblocks, finds no state row, returns false, and leaves
-- zero connection rows and zero Vault secrets.
-- ===========================================================================
INSERT INTO public.oauth_states
  (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
VALUES
  ('uaocr-race-order-1', 'anthropic', 'v-r1', 'https://example.com/cb',
   'user', '77777777-7777-4777-8777-777777777777'::uuid,
   '{"kind":"pkce","exchanging":true}', clock_timestamp() + interval '5 minutes');

SELECT extensions.dblink_exec('uaocr_sess_1', 'BEGIN');
SELECT extensions.dblink_exec(
  'uaocr_sess_1',
  format(
    $q$DO $$ BEGIN PERFORM public.uaocr_test_assert_target('%s'::uuid); PERFORM public.uaocr_test_run_disconnect(); END $$ $q$,
    (SELECT run_id::text FROM uaocr_expected_run)
  )
);
SELECT extensions.dblink_send_query(
  'uaocr_sess_2',
  format(
    $q$WITH guard AS MATERIALIZED (
           SELECT public.uaocr_test_assert_target('%s'::uuid) AS ok
         )
       SELECT public.consume_state_and_save_user_ai_oauth_credentials(
         'uaocr-race-order-1', 'anthropic', 'claude',
         '77777777-7777-4777-8777-777777777777'::uuid,
         '{"kind":"pkce","exchanging":true}', NULL,
         '{"access":"uaocr-a-race","refresh":"uaocr-r-race","expires":999}'::jsonb,
         'uaocr-race-acct', now() + interval '1 hour', clock_timestamp()
       ) FROM guard$q$,
    (SELECT run_id::text FROM uaocr_expected_run)
  )
);
SELECT public.uaocr_test_wait_advisory_contender(:'uaocr_sess1_app', :'uaocr_sess2_app');
SELECT extensions.dblink_exec('uaocr_sess_1', 'COMMIT');

CREATE TEMP TABLE uaocr_order1_results(step text, ok boolean);
INSERT INTO uaocr_order1_results
  SELECT 'consume', c.ok FROM extensions.dblink_get_result('uaocr_sess_2') AS c(ok boolean);
SELECT * FROM extensions.dblink_get_result('uaocr_sess_2') AS drained(ok boolean);

DO $uaocr_assert_order1$
DECLARE
  v_consume_ok boolean;
BEGIN
  SELECT ok INTO STRICT v_consume_ok FROM uaocr_order1_results WHERE step = 'consume';
  IF v_consume_ok IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: Order 1 consume after disconnect returned %, expected false', v_consume_ok;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaocr-race-order-1') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left oauth_states row behind';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.user_ai_oauth_connections
     WHERE user_id = '77777777-7777-4777-8777-777777777777'::uuid
       AND oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left connection row behind after disconnect';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%:anthropic:%') THEN
    RAISE EXCEPTION 'FAIL: Order 1 left Vault secret behind after disconnect';
  END IF;
END $uaocr_assert_order1$;
DROP TABLE uaocr_order1_results;

-- ===========================================================================
-- Order 2: the login completion holds the pair advisory lock (it writes the
-- Vault secret and the connection row inside the lock), the disconnect
-- contends on that exact advisory lock (verified via pg_locks).
--
-- Only after the contention is confirmed does sess_1 commit; the disconnect
-- then unblocks and removes the newly created connection and its Vault
-- secret.
-- ===========================================================================
INSERT INTO public.oauth_states
  (state, provider_code, code_verifier, redirect_uri, scope_kind, user_id, return_to, expires_at)
VALUES
  ('uaocr-race-order-2', 'anthropic', 'v-r2', 'https://example.com/cb',
   'user', '77777777-7777-4777-8777-777777777777'::uuid,
   '{"kind":"pkce","exchanging":true}', clock_timestamp() + interval '5 minutes');

SELECT extensions.dblink_exec('uaocr_sess_1', 'BEGIN');
CREATE TEMP TABLE uaocr_order2_results(step text, ok boolean);
INSERT INTO uaocr_order2_results
  SELECT 'consume', c.ok
    FROM extensions.dblink(
      'uaocr_sess_1',
      format(
        $q$WITH guard AS MATERIALIZED (
               SELECT public.uaocr_test_assert_target('%s'::uuid) AS ok
             )
           SELECT public.consume_state_and_save_user_ai_oauth_credentials(
             'uaocr-race-order-2', 'anthropic', 'claude',
             '77777777-7777-4777-8777-777777777777'::uuid,
             '{"kind":"pkce","exchanging":true}', NULL,
             '{"access":"uaocr-a-order2","refresh":"uaocr-r-order2","expires":998}'::jsonb,
             'uaocr-order2-acct', now() + interval '1 hour', clock_timestamp()
           ) FROM guard$q$,
        (SELECT run_id::text FROM uaocr_expected_run)
      )
    ) AS c(ok boolean);

SELECT extensions.dblink_send_query('uaocr_sess_2', 'SELECT public.uaocr_test_run_disconnect()');
SELECT public.uaocr_test_wait_advisory_contender(:'uaocr_sess1_app', :'uaocr_sess2_app');
SELECT extensions.dblink_exec('uaocr_sess_1', 'COMMIT');

INSERT INTO uaocr_order2_results
  SELECT 'disconnect', d.ok FROM extensions.dblink_get_result('uaocr_sess_2') AS d(ok boolean);
SELECT * FROM extensions.dblink_get_result('uaocr_sess_2') AS drained(ok boolean);

DO $uaocr_assert_order2$
DECLARE
  v_consume_ok boolean;
  v_disconnect_ok boolean;
BEGIN
  SELECT ok INTO STRICT v_consume_ok FROM uaocr_order2_results WHERE step = 'consume';
  SELECT ok INTO STRICT v_disconnect_ok FROM uaocr_order2_results WHERE step = 'disconnect';
  IF v_consume_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Order 2 first consume returned %, expected true', v_consume_ok;
  END IF;
  IF v_disconnect_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: Order 2 contending disconnect returned %, expected true', v_disconnect_ok;
  END IF;
  IF EXISTS (SELECT 1 FROM public.oauth_states WHERE state = 'uaocr-race-order-2') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left oauth_states row behind';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.user_ai_oauth_connections
     WHERE user_id = '77777777-7777-4777-8777-777777777777'::uuid
       AND oauth_provider = 'anthropic') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left connection row behind after the contending disconnect finished';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name LIKE 'user_ai_oauth:%:anthropic:%') THEN
    RAISE EXCEPTION 'FAIL: Order 2 left Vault secret behind after the contending disconnect finished';
  END IF;
END $uaocr_assert_order2$;
DROP TABLE uaocr_order2_results;

SELECT extensions.dblink_disconnect('uaocr_sess_1');
SELECT extensions.dblink_disconnect('uaocr_sess_2');

-- Leave nothing behind - but only what THIS suite owns. The SAME shared
-- cleanup function the preflight used, so the two can never drift apart.
SELECT pg_temp.uaocr_cleanup_fixtures();

-- The test user goes too.
DELETE FROM auth.users WHERE id = '77777777-7777-4777-8777-777777777777';

-- RELEASE THE SUITE LOCK (and prove it was held).
DO $uaocr_suite_unlock$
DECLARE
  v_released boolean;
BEGIN
  v_released := pg_advisory_unlock(hashtext('user_ai_oauth_connections_race_suite'), 1);
  IF NOT v_released THEN
    RAISE EXCEPTION 'FAIL: the suite advisory lock was not held, so the lock accounting is broken';
  END IF;
END $uaocr_suite_unlock$;

\echo '=== user_ai_oauth_connections_race: ALL CHECKS PASSED ==='
