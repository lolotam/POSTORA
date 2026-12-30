-- ============================================================================
-- post_quota_advisory_consistency.sql
--
-- Independent Heavy regression suite for Issue #759 (T231 / US2):
-- Consistent post-quota advisory hints during timezone saves and concurrent
-- row commits (Option B: body-only inlining).
--
-- Spec: docs/specs/2026-12-24-post-quota-advisory-consistency-759.md
-- Plan: docs/superpowers/plans/2026-12-24-post-quota-advisory-consistency-759.md
--
-- WHAT THIS SUITE PROVES
--   Every advisory quota RPC returns one coherent MVCC snapshot (S0):
--     A  post_quota_check_service (reservation mode, UTC -> Asia/Kuwait)
--     B  post_quota_check_self as authenticated (owner, exclude, 42501 checks)
--     C  post_quota_status as authenticated (named + default args)
--     D  admin_post_quota_usage as authenticated admin (F2 clock-anchored T_ref)
--     E  TikTok hints (service + self) for original reservations + retry additions
--     F  creation_date mode (F2 clock-anchored T_ref; TikTok uses snapshot tz)
--     G  concurrent row-commit snapshot isolation (no timezone change)
--     H  quiescent parity vs VOLATILE counters + edge cases
--     I  catalog, ACL, volatility, post-#731 hashes, zero new helpers, rollout
--
-- SAFETY
--   * Commits synthetic fixtures so two dblink sessions observe them.
--   * Refuses to run unless connected to a disposable *_harness database marked
--     with 'postora_disposable_harness'.
--   * Acquires a session-level suite advisory lock so two runs never collide.
--   * Uses dedicated UUID namespace f1000000 / f2000000 / f3000000 and creates
--     zero persistent helper functions in public.
--   * Runs shared pg_temp.pqa_cleanup_fixtures() both before precheck and at
--     the end, restoring app_settings to shipped defaults.
--   * Uses distinct barrier lock keys 101..109 and explicit COMMIT/ROLLBACK on
--     both dblink sessions after every case (F3).
--   * Sets TIME ZONE 'UTC' explicitly on controller, Session A, and Session B
--     (F7).
--   * Aggregates per-case failures in pg_temp.pqa_failures and raises one
--     summary exception after cleanup so one pre-fix CI run captures full RED
--     diagnostics across every behavioral path.
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database. NEVER production.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== post_quota_advisory_consistency: start ==='

SET TIME ZONE 'UTC';

-- ---------------------------------------------------------------------------
-- Disposable-database guard (matches post_quota_reservation_races.sql)
-- ---------------------------------------------------------------------------
DO $pqa_guard$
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
  IF v_marker IS NULL OR v_marker !~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$ THEN
    RAISE EXCEPTION 'FAIL: % is not marked ''postora_disposable_harness''', v_db;
  END IF;
END $pqa_guard$;

-- ---------------------------------------------------------------------------
-- Session-level suite lock
-- ---------------------------------------------------------------------------
DO $pqa_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('post_quota_advisory_consistency_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another post_quota_advisory_consistency.sql invocation is already active on this database';
  END IF;
END $pqa_suite_lock$;

-- ---------------------------------------------------------------------------
-- Shared cleanup (pg_temp only; zero persistent helpers in public)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp.pqa_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  v_conns text[];
BEGIN
  v_conns := extensions.dblink_get_connections();
  IF v_conns IS NOT NULL THEN
    IF 'pqa_sess_a' = ANY (v_conns) THEN
      BEGIN
        PERFORM extensions.dblink_cancel_query('pqa_sess_a');
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
      BEGIN
        PERFORM extensions.dblink_disconnect('pqa_sess_a');
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END IF;
    IF 'pqa_sess_b' = ANY (v_conns) THEN
      BEGIN
        PERFORM extensions.dblink_cancel_query('pqa_sess_b');
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
      BEGIN
        PERFORM extensions.dblink_disconnect('pqa_sess_b');
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END IF;
  END IF;

  DELETE FROM public.post_tiktok_retry_additions
   WHERE post_id IN (
     SELECT p.id FROM public.posts p
      WHERE p.user_id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                          AND 'f1000000-0000-4000-8000-000000000009'::uuid
         OR p.id BETWEEN 'f3000000-0000-4000-8000-000000000001'::uuid
                     AND 'f3000000-0000-4000-8000-000000000099'::uuid
   );

  DELETE FROM public.posts
   WHERE user_id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                     AND 'f1000000-0000-4000-8000-000000000009'::uuid
      OR id BETWEEN 'f3000000-0000-4000-8000-000000000001'::uuid
                AND 'f3000000-0000-4000-8000-000000000099'::uuid;

  DELETE FROM public.social_accounts
   WHERE id BETWEEN 'f2000000-0000-4000-8000-000000000001'::uuid
                AND 'f2000000-0000-4000-8000-000000000009'::uuid;

  DELETE FROM public.user_quotas
   WHERE user_id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                     AND 'f1000000-0000-4000-8000-000000000009'::uuid;

  DELETE FROM public.user_roles
   WHERE user_id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                     AND 'f1000000-0000-4000-8000-000000000009'::uuid;

  DELETE FROM auth.users
   WHERE id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                AND 'f1000000-0000-4000-8000-000000000009'::uuid;

  UPDATE public.app_settings
     SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  UPDATE public.app_settings
     SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
END $fn$;

-- Failure accumulator (temp table; survives commits within this session)
DROP TABLE IF EXISTS pg_temp.pqa_failures;
CREATE TEMP TABLE pqa_failures (
  id      serial PRIMARY KEY,
  case_id text NOT NULL,
  detail  text NOT NULL
);

-- Clock-anchor context table for Cases D and F (persists across top-level autocommitted statements)
DROP TABLE IF EXISTS pg_temp.pqa_ctx;
CREATE TEMP TABLE pqa_ctx (
  case_id text PRIMARY KEY,
  t_ref   timestamptz NOT NULL,
  d       date NOT NULL,
  m       date,
  e       date,
  ts_d    timestamptz NOT NULL,
  ts_e    timestamptz,
  ts_c    timestamptz
);

CREATE OR REPLACE FUNCTION pg_temp.pqa_record_failure(p_case text, p_detail text)
RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO pg_temp.pqa_failures (case_id, detail) VALUES (p_case, p_detail);
  RAISE NOTICE 'RED [%] %', p_case, p_detail;
END $fn$;

CREATE OR REPLACE FUNCTION pg_temp.pqa_assert(
  p_cond   boolean,
  p_case   text,
  p_detail text
)
RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  IF p_cond IS DISTINCT FROM true THEN
    PERFORM pg_temp.pqa_record_failure(p_case, p_detail);
  END IF;
END $fn$;

-- Safe transaction teardown on both dblink sessions (F3)
CREATE OR REPLACE FUNCTION pg_temp.pqa_rollback_both()
RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  v_conns text[];
BEGIN
  v_conns := extensions.dblink_get_connections();
  IF v_conns IS NOT NULL AND 'pqa_sess_a' = ANY (v_conns) THEN
    BEGIN
      PERFORM extensions.dblink_cancel_query('pqa_sess_a');
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    BEGIN
      PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a', false) AS d(x text);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    BEGIN
      PERFORM extensions.dblink_exec('pqa_sess_a', 'ROLLBACK', false);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END IF;
  IF v_conns IS NOT NULL AND 'pqa_sess_b' = ANY (v_conns) THEN
    BEGIN
      PERFORM extensions.dblink_cancel_query('pqa_sess_b');
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    BEGIN
      PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_b', false) AS d(x text);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    BEGIN
      PERFORM extensions.dblink_exec('pqa_sess_b', 'ROLLBACK', false);
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END IF;
END $fn$;

-- Bounded poll proving Session B genuinely blocks Session A via pg_blocking_pids
CREATE OR REPLACE FUNCTION pg_temp.pqa_wait_blocked(
  p_sess_b_pid integer,
  p_sess_a_pid integer
)
RETURNS boolean
LANGUAGE plpgsql AS $fn$
DECLARE
  i integer;
BEGIN
  FOR i IN 1..100 LOOP
    IF p_sess_b_pid = ANY (pg_catalog.pg_blocking_pids(p_sess_a_pid)) THEN
      RETURN true;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RETURN false;
END $fn$;

-- ---------------------------------------------------------------------------
-- Preflight cleanup + precheck
-- ---------------------------------------------------------------------------
SELECT pg_temp.pqa_cleanup_fixtures();

DO $pqa_precheck$
BEGIN
  IF EXISTS (
       SELECT 1 FROM auth.users
        WHERE id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
                     AND 'f1000000-0000-4000-8000-000000000009'::uuid
     )
     OR EXISTS (
       SELECT 1 FROM public.social_accounts
        WHERE id BETWEEN 'f2000000-0000-4000-8000-000000000001'::uuid
                     AND 'f2000000-0000-4000-8000-000000000009'::uuid
     )
     OR EXISTS (
       SELECT 1 FROM public.posts
        WHERE id BETWEEN 'f3000000-0000-4000-8000-000000000001'::uuid
                     AND 'f3000000-0000-4000-8000-000000000099'::uuid
     ) THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing post_quota_advisory_consistency fixture row';
  END IF;
END $pqa_precheck$;

-- ---------------------------------------------------------------------------
-- Connect two dedicated dblink sessions (bound explicitly to this server)
-- ---------------------------------------------------------------------------
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 56) || '_pqa_a'
         ELSE 'postora_pqa_sess_a'
       END AS pqa_app_a \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 56) || '_pqa_b'
         ELSE 'postora_pqa_sess_b'
       END AS pqa_app_b \gset

SELECT extensions.dblink_connect(
  'pqa_sess_a',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'pqa_app_a'
);
SELECT extensions.dblink_connect(
  'pqa_sess_b',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'pqa_app_b'
);

-- F7: Explicit UTC timezone on both worker sessions
SELECT extensions.dblink_exec('pqa_sess_a', 'SET TIME ZONE ''UTC''');
SELECT extensions.dblink_exec('pqa_sess_b', 'SET TIME ZONE ''UTC''');

-- ---------------------------------------------------------------------------
-- Base fixtures (users, quotas, roles, social accounts)
--
-- Users:
--   ...0001 : Cases A, B, C (reservation mode, UTC -> Asia/Kuwait, daily=2, month=100)
--   ...0002 : Foreign user (negative exclude/account tests)
--   ...0003 : Admin user (Case D caller)
--   ...0004 : Admin subject (Case D affected user, UTC -> Asia/Kuwait)
--   ...0005 : Admin control user (Case D unaffected user, stays UTC)
--   ...0006 : TikTok user (Cases E, F, unlimited plan, cap=5)
--   ...0007 : Concurrent row-commit user (Case G, daily=5, month=100)
--   ...0008 : Quiescent parity & timezone fallback user (Case H)
--   ...0009 : Extreme timezone offsets user (Case H)
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('f1000000-0000-4000-8000-000000000001', 'pqa-owner@example.invalid'),
  ('f1000000-0000-4000-8000-000000000002', 'pqa-foreign@example.invalid'),
  ('f1000000-0000-4000-8000-000000000003', 'pqa-admin@example.invalid'),
  ('f1000000-0000-4000-8000-000000000004', 'pqa-admin-subj@example.invalid'),
  ('f1000000-0000-4000-8000-000000000005', 'pqa-admin-ctrl@example.invalid'),
  ('f1000000-0000-4000-8000-000000000006', 'pqa-tiktok@example.invalid'),
  ('f1000000-0000-4000-8000-000000000007', 'pqa-commit@example.invalid'),
  ('f1000000-0000-4000-8000-000000000008', 'pqa-parity@example.invalid'),
  ('f1000000-0000-4000-8000-000000000009', 'pqa-extreme@example.invalid');

INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day) VALUES
  ('f1000000-0000-4000-8000-000000000001',  2, 100, -1),
  ('f1000000-0000-4000-8000-000000000002',  2, 100, -1),
  ('f1000000-0000-4000-8000-000000000003', -1,  -1, -1),
  ('f1000000-0000-4000-8000-000000000004', 10, 100, -1),
  ('f1000000-0000-4000-8000-000000000005', 10, 100, -1),
  ('f1000000-0000-4000-8000-000000000006', -1,  -1, -1),
  ('f1000000-0000-4000-8000-000000000007',  5, 100, -1),
  ('f1000000-0000-4000-8000-000000000008', 10, 100, -1),
  ('f1000000-0000-4000-8000-000000000009', 10, 100, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

INSERT INTO public.user_roles (user_id, role)
VALUES ('f1000000-0000-4000-8000-000000000003', 'admin'::public.app_role)
ON CONFLICT (user_id, role) DO NOTHING;

UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id BETWEEN 'f1000000-0000-4000-8000-000000000001'::uuid
              AND 'f1000000-0000-4000-8000-000000000009'::uuid;

-- Social accounts
INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('f2000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000006', 'tiktok', 'pqa-tt-active',   'pqa_tt_active',   'fixture-token', true),
  ('f2000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000006', 'tiktok', 'pqa-tt-inactive', 'pqa_tt_inactive', 'fixture-token', false),
  ('f2000000-0000-4000-8000-000000000003', 'f1000000-0000-4000-8000-000000000002', 'tiktok', 'pqa-tt-foreign',  'pqa_tt_foreign',  'fixture-token', true),
  ('f2000000-0000-4000-8000-000000000004', 'f1000000-0000-4000-8000-000000000007', 'tiktok', 'pqa-tt-commit',   'pqa_tt_commit',   'fixture-token', true),
  ('f2000000-0000-4000-8000-000000000005', 'f1000000-0000-4000-8000-000000000008', 'tiktok', 'pqa-tt-parity',   'pqa_tt_parity',   'fixture-token', true);

-- ===========================================================================
-- CASE A (S1): post_quota_check_service reservation mode (lock key 101)
--   2027-01-31 22:30:00+00, UTC -> Asia/Kuwait, daily=2, monthly=100
-- ===========================================================================
UPDATE public.app_settings
   SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000001'::uuid;

-- Seed two posts with pinned reservation_at (replica role bypasses trg_posts_pin_publish_requested_at)
BEGIN;
SET LOCAL session_replication_role = 'replica';
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES
  ('f3000000-0000-4000-8000-000000000001'::uuid, 'f1000000-0000-4000-8000-000000000001'::uuid, ARRAY['facebook'], 'scheduled', '2027-01-31 22:30:00+00'::timestamptz, now(), '2027-01-31 22:30:00+00'::timestamptz, 2, ARRAY[]::uuid[]),
  ('f3000000-0000-4000-8000-000000000002'::uuid, 'f1000000-0000-4000-8000-000000000001'::uuid, ARRAY['facebook'], 'scheduled', '2027-01-31 22:30:00+00'::timestamptz, now(), '2027-01-31 22:30:00+00'::timestamptz, 2, ARRAY[]::uuid[]);
SET LOCAL session_replication_role = 'origin';
COMMIT;

DO $case_a$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000001';
  c_p1       constant uuid := 'f3000000-0000-4000-8000-000000000001';
  c_p2       constant uuid := 'f3000000-0000-4000-8000-000000000002';
  c_at       constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  c_lock_key constant integer := 101;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_before   jsonb;
  v_during   jsonb;
  v_after    jsonb;
BEGIN
  PERFORM pg_temp.pqa_assert(
    (SELECT count(*) = 2 FROM public.posts WHERE id IN (c_p1, c_p2) AND reservation_at = c_at),
    'A-setup', 'fixture reservation_at was not pinned to 2027-01-31 22:30:00+00'
  );

  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  -- Before save (quiescent UTC)
  SELECT public.post_quota_check_service(c_user, c_at, NULL) INTO v_before;

  -- Session B holds barrier lock 101
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  -- Session A opens transaction and waits at barrier gate
  PERFORM extensions.dblink_exec('pqa_sess_a', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::uuid AS uid,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_check_service(g.uid, g.at_ts, NULL)
        FROM gate g
    $q$, c_lock_key, c_user, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(
    v_blocked, 'A-barrier',
    format('Session A (pid %s) was not blocked by Session B (pid %s) on lock %s', v_pid_a, v_pid_b, c_lock_key)
  );

  -- Session B saves Asia/Kuwait and commits (releases barrier lock 101)
  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_during
    FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  -- After save (fresh statement in Asia/Kuwait)
  SELECT public.post_quota_check_service(c_user, c_at, NULL) INTO v_after;

  RAISE NOTICE 'CASE A (pidA=%, pidB=%, blocked=%): before=% | during=% | after=%',
    v_pid_a, v_pid_b, v_blocked, v_before, v_during, v_after;

  -- Before assertions
  PERFORM pg_temp.pqa_assert(
    (v_before ->> 'timezone') = 'UTC'
    AND (v_before ->> 'timezone_source') = 'profile'
    AND (v_before -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_before -> 'monthly' ->> 'month') = '2027-01'
    AND (v_before -> 'daily' ->> 'used')::integer = 2
    AND (v_before -> 'monthly' ->> 'used')::integer = 2
    AND (v_before ->> 'allowed')::boolean = false
    AND (v_before ->> 'scope') = 'daily'
    AND (v_before -> 'daily' ->> 'resets_at')::timestamptz = '2027-02-01 00:00:00+00'::timestamptz
    AND (v_before -> 'monthly' ->> 'resets_at')::timestamptz = '2027-02-01 00:00:00+00'::timestamptz,
    'A-before', format('unexpected before payload: %s', v_before)
  );

  -- During barrier assertions (must remain pure UTC snapshot S0)
  PERFORM pg_temp.pqa_assert(
    (v_during ->> 'timezone') = 'UTC'
    AND (v_during ->> 'timezone_source') = 'profile'
    AND (v_during -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_during -> 'monthly' ->> 'month') = '2027-01'
    AND (v_during -> 'daily' ->> 'used')::integer = 2
    AND (v_during -> 'monthly' ->> 'used')::integer = 2
    AND (v_during ->> 'allowed')::boolean = false
    AND (v_during ->> 'scope') = 'daily'
    AND (v_during -> 'daily' ->> 'resets_at')::timestamptz = '2027-02-01 00:00:00+00'::timestamptz
    AND (v_during -> 'monthly' ->> 'resets_at')::timestamptz = '2027-02-01 00:00:00+00'::timestamptz,
    'A-during', format('stale/mixed snapshot during barrier: %s', v_during)
  );

  -- After save assertions (must reflect Asia/Kuwait snapshot S1)
  PERFORM pg_temp.pqa_assert(
    (v_after ->> 'timezone') = 'Asia/Kuwait'
    AND (v_after ->> 'timezone_source') = 'profile'
    AND (v_after -> 'daily' ->> 'day') = '2027-02-01'
    AND (v_after -> 'monthly' ->> 'month') = '2027-02'
    AND (v_after -> 'daily' ->> 'used')::integer = 2
    AND (v_after -> 'monthly' ->> 'used')::integer = 2
    AND (v_after ->> 'allowed')::boolean = false
    AND (v_after ->> 'scope') = 'daily'
    AND (v_after -> 'daily' ->> 'resets_at')::timestamptz = '2027-02-01 21:00:00+00'::timestamptz
    AND (v_after -> 'monthly' ->> 'resets_at')::timestamptz = '2027-02-28 21:00:00+00'::timestamptz,
    'A-after', format('unexpected after payload: %s', v_after)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('A-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_a$;

-- ===========================================================================
-- CASE B (S2): post_quota_check_self as authenticated (lock keys 102, 109)
--   barrier with & without owner p_exclude_post_id, foreign exclude 42501,
--   unauthenticated 42501
-- ===========================================================================
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000001'::uuid;

-- Foreign post for ownership check (committed at top level with pinned reservation_at)
BEGIN;
SET LOCAL session_replication_role = 'replica';
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES ('f3000000-0000-4000-8000-000000000003'::uuid, 'f1000000-0000-4000-8000-000000000002'::uuid, ARRAY['facebook'], 'scheduled', '2027-01-31 22:30:00+00'::timestamptz, now(), '2027-01-31 22:30:00+00'::timestamptz, 2, ARRAY[]::uuid[])
ON CONFLICT (id) DO NOTHING;
SET LOCAL session_replication_role = 'origin';
COMMIT;

DO $case_b1$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000001';
  c_at       constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  c_lock_key constant integer := 102;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_during   jsonb;
BEGIN
  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  -- Subcase B1: barrier without exclude_post_id
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', format($s$
    BEGIN;
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = %L;
    SET LOCAL request.jwt.claims = %L;
  $s$, c_user, json_build_object('sub', c_user, 'role', 'authenticated')::text));

  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_check_self(g.at_ts, NULL)
        FROM gate g
    $q$, c_lock_key, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(
    v_blocked, 'B-barrier',
    format('Session A (pid %s) was not blocked by Session B (pid %s) on lock %s', v_pid_a, v_pid_b, c_lock_key)
  );

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_during
    FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  RAISE NOTICE 'CASE B1 (pidA=%, pidB=%): during=%', v_pid_a, v_pid_b, v_during;

  PERFORM pg_temp.pqa_assert(
    (v_during ->> 'timezone') = 'UTC'
    AND (v_during -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_during -> 'daily' ->> 'used')::integer = 2
    AND (v_during -> 'monthly' ->> 'used')::integer = 2
    AND (v_during ->> 'allowed')::boolean = false,
    'B-during', format('stale/mixed snapshot in post_quota_check_self: %s', v_during)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('B1-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_b1$;

-- Ensure Asia/Kuwait is committed before Subcase B2
UPDATE public.profiles
   SET preferred_timezone = 'Asia/Kuwait'
 WHERE id = 'f1000000-0000-4000-8000-000000000001'::uuid;

DO $case_b2$
DECLARE
  c_user      constant uuid := 'f1000000-0000-4000-8000-000000000001';
  c_p1        constant uuid := 'f3000000-0000-4000-8000-000000000001';
  c_p_foreign constant uuid := 'f3000000-0000-4000-8000-000000000003';
  c_at        constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  c_lock_key  constant integer := 109;
  v_pid_a     integer;
  v_pid_b     integer;
  v_blocked   boolean;
  v_excl      jsonb;
  v_after     jsonb;
  v_err       text;
BEGIN
  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  -- Subcase B2: owner exclude_post_id under barrier (Asia/Kuwait -> UTC, distinct key 109)
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', format($s$
    BEGIN;
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = %L;
    SET LOCAL request.jwt.claims = %L;
  $s$, c_user, json_build_object('sub', c_user, 'role', 'authenticated')::text));

  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::timestamptz AS at_ts,
               %L::uuid AS excl_id
      )
      SELECT public.post_quota_check_self(g.at_ts, g.excl_id)
        FROM gate g
    $q$, c_lock_key, c_at, c_p1)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(
    v_blocked, 'B-excl-barrier',
    format('Session A (pid %s) was not blocked by Session B (pid %s) on lock %s (exclude)', v_pid_a, v_pid_b, c_lock_key)
  );

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''UTC'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_excl
    FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);

  SELECT r.res INTO v_after
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.post_quota_check_self(%L::timestamptz, %L::uuid)', c_at, c_p1)
    ) AS r(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  RAISE NOTICE 'CASE B2 (pidA=%, pidB=%): during_excl=% | after_excl=%',
    v_pid_a, v_pid_b, v_excl, v_after;

  PERFORM pg_temp.pqa_assert(
    (v_excl ->> 'timezone') = 'Asia/Kuwait'
    AND (v_excl -> 'daily' ->> 'day') = '2027-02-01'
    AND (v_excl -> 'daily' ->> 'used')::integer = 1
    AND (v_excl -> 'monthly' ->> 'used')::integer = 1
    AND (v_excl ->> 'allowed')::boolean = true,
    'B-excl-during', format('stale/mixed snapshot in post_quota_check_self(exclude): %s', v_excl)
  );

  PERFORM pg_temp.pqa_assert(
    (v_after ->> 'timezone') = 'UTC'
    AND (v_after -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_after -> 'daily' ->> 'used')::integer = 1
    AND (v_after -> 'monthly' ->> 'used')::integer = 1
    AND (v_after ->> 'allowed')::boolean = true,
    'B-excl-after', format('unexpected after(exclude) payload: %s', v_after)
  );

  -- Subcase B3: foreign exclude_post_id -> 42501
  v_err := NULL;
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', c_user::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', c_user, 'role', 'authenticated')::text, true);
    PERFORM public.post_quota_check_self(c_at, c_p_foreign);
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE;
  END;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM pg_temp.pqa_assert(
    v_err = '42501', 'B-foreign-exclude',
    format('expected 42501 for foreign p_exclude_post_id, got %s', coalesce(v_err, '<no error>'))
  );

  -- Subcase B4: unauthenticated -> 42501
  v_err := NULL;
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claims', '{}', true);
    PERFORM public.post_quota_check_self(c_at, NULL);
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE;
  END;
  PERFORM pg_temp.pqa_assert(
    v_err = '42501', 'B-unauth',
    format('expected 42501 when unauthenticated, got %s', coalesce(v_err, '<no error>'))
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('B2-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_b2$;

-- ===========================================================================
-- CASE C (S2): post_quota_status as authenticated (lock key 103)
--   named args p_publish_at / p_exclude_post_id + default-arg call
-- ===========================================================================
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000001'::uuid;

DO $case_c$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000001';
  c_p1       constant uuid := 'f3000000-0000-4000-8000-000000000001';
  c_at       constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  c_lock_key constant integer := 103;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_during   jsonb;
  v_after    jsonb;
  v_default  jsonb;
BEGIN
  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', format($s$
    BEGIN;
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = %L;
    SET LOCAL request.jwt.claims = %L;
  $s$, c_user, json_build_object('sub', c_user, 'role', 'authenticated')::text));

  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_status(p_publish_at => g.at_ts, p_exclude_post_id => NULL)
        FROM gate g
    $q$, c_lock_key, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(
    v_blocked, 'C-barrier',
    format('Session A (pid %s) was not blocked by Session B (pid %s) on lock %s', v_pid_a, v_pid_b, c_lock_key)
  );

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_during
    FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);

  SELECT r.res INTO v_after
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.post_quota_status(p_publish_at => %L::timestamptz, p_exclude_post_id => %L::uuid)', c_at, c_p1)
    ) AS r(res jsonb);

  -- Default-arg call post_quota_status()
  SELECT r.res INTO v_default
    FROM extensions.dblink('pqa_sess_a', 'SELECT public.post_quota_status()') AS r(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  RAISE NOTICE 'CASE C (pidA=%, pidB=%): during=% | after_excl=% | default_tz=%',
    v_pid_a, v_pid_b, v_during, v_after, v_default ->> 'timezone';

  PERFORM pg_temp.pqa_assert(
    (v_during ->> 'timezone') = 'UTC'
    AND (v_during -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_during -> 'daily' ->> 'used')::integer = 2
    AND (v_during -> 'monthly' ->> 'used')::integer = 2
    AND (v_during ->> 'allowed')::boolean = false,
    'C-during', format('stale/mixed snapshot in post_quota_status: %s', v_during)
  );

  PERFORM pg_temp.pqa_assert(
    (v_after ->> 'timezone') = 'Asia/Kuwait'
    AND (v_after -> 'daily' ->> 'day') = '2027-02-01'
    AND (v_after -> 'daily' ->> 'used')::integer = 1
    AND (v_after -> 'monthly' ->> 'used')::integer = 1
    AND (v_after ->> 'allowed')::boolean = true,
    'C-after-excl', format('unexpected after(exclude) in post_quota_status: %s', v_after)
  );

  PERFORM pg_temp.pqa_assert(
    (v_default ->> 'timezone') = 'Asia/Kuwait'
    AND jsonb_typeof(v_default -> 'daily') = 'object'
    AND jsonb_typeof(v_default -> 'monthly') = 'object'
    AND jsonb_typeof(v_default -> 'tiktok') = 'array',
    'C-default', format('unexpected default-arg post_quota_status(): %s', v_default)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('C-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_c$;

-- ===========================================================================
-- CASE D (S3): admin_post_quota_usage as authenticated admin (lock key 104)
--   F2 clock-anchored T_ref, affected + control user, D=E safe,
--   non-admin 42501, NULL/empty/duplicate/NULL-element arrays, ordering,
--   creation_date mode reservation counting
-- ===========================================================================
-- (a) Reservation mode + UTC profiles (committed at top level)
UPDATE public.app_settings
   SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id IN ('f1000000-0000-4000-8000-000000000004'::uuid, 'f1000000-0000-4000-8000-000000000005'::uuid);

-- (b) Open Session A FIRST and store its now() in pg_temp.pqa_ctx
SELECT extensions.dblink_exec('pqa_sess_a', format($s$
  BEGIN;
  SET LOCAL TIME ZONE 'UTC';
  SET LOCAL ROLE authenticated;
  SET LOCAL request.jwt.claim.sub = %L;
  SET LOCAL request.jwt.claims = %L;
$s$, 'f1000000-0000-4000-8000-000000000003'::uuid,
     json_build_object('sub', 'f1000000-0000-4000-8000-000000000003'::uuid, 'role', 'authenticated')::text));

INSERT INTO pg_temp.pqa_ctx (case_id, t_ref, d, m, e, ts_d, ts_e, ts_c)
SELECT 'D',
       t.ts,
       (t.ts AT TIME ZONE 'UTC')::date,
       date_trunc('month', t.ts AT TIME ZONE 'UTC')::date,
       (date_trunc('month', t.ts AT TIME ZONE 'UTC')::date + interval '1 month' - interval '1 day')::date,
       ((t.ts AT TIME ZONE 'UTC')::date::timestamp + interval '22 hours 30 minutes') AT TIME ZONE 'UTC',
       (((date_trunc('month', t.ts AT TIME ZONE 'UTC')::date + interval '1 month' - interval '1 day')::date)::timestamp + interval '22 hours 30 minutes') AT TIME ZONE 'UTC',
       ((t.ts AT TIME ZONE 'UTC')::date::timestamp + interval '12 hours') AT TIME ZONE 'UTC'
  FROM extensions.dblink('pqa_sess_a', 'SELECT now()') AS t(ts timestamptz)
ON CONFLICT (case_id) DO UPDATE SET
  t_ref = EXCLUDED.t_ref, d = EXCLUDED.d, m = EXCLUDED.m, e = EXCLUDED.e,
  ts_d = EXCLUDED.ts_d, ts_e = EXCLUDED.ts_e, ts_c = EXCLUDED.ts_c;

-- (c) Seed fixtures at top level with pinned reservation_at (replica role bypasses trg_posts_pin_publish_requested_at)
BEGIN;
SET LOCAL session_replication_role = 'replica';
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
SELECT x.id, x.uid, ARRAY['facebook'], 'scheduled', x.ts, now(), x.ts, 2, ARRAY[]::uuid[]
  FROM pg_temp.pqa_ctx c
 CROSS JOIN LATERAL (VALUES
   ('f3000000-0000-4000-8000-000000000011'::uuid, 'f1000000-0000-4000-8000-000000000004'::uuid, c.ts_d),
   ('f3000000-0000-4000-8000-000000000012'::uuid, 'f1000000-0000-4000-8000-000000000004'::uuid, c.ts_d),
   ('f3000000-0000-4000-8000-000000000015'::uuid, 'f1000000-0000-4000-8000-000000000005'::uuid, c.ts_c)
 ) AS x(id, uid, ts)
 WHERE c.case_id = 'D';

INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
SELECT x.id, 'f1000000-0000-4000-8000-000000000004'::uuid, ARRAY['facebook'], 'scheduled', c.ts_e, now(), c.ts_e, 2, ARRAY[]::uuid[]
  FROM pg_temp.pqa_ctx c
 CROSS JOIN (VALUES
   ('f3000000-0000-4000-8000-000000000013'::uuid),
   ('f3000000-0000-4000-8000-000000000014'::uuid)
 ) AS x(id)
 WHERE c.case_id = 'D' AND c.e <> c.d;
SET LOCAL session_replication_role = 'origin';
COMMIT;

DO $case_d$
DECLARE
  c_admin    constant uuid := 'f1000000-0000-4000-8000-000000000003';
  c_subj     constant uuid := 'f1000000-0000-4000-8000-000000000004';
  c_ctrl     constant uuid := 'f1000000-0000-4000-8000-000000000005';
  c_d1       constant uuid := 'f3000000-0000-4000-8000-000000000011';
  c_d2       constant uuid := 'f3000000-0000-4000-8000-000000000012';
  c_e1       constant uuid := 'f3000000-0000-4000-8000-000000000013';
  c_e2       constant uuid := 'f3000000-0000-4000-8000-000000000014';
  c_lock_key constant integer := 104;
  v_t_ref    timestamptz;
  v_t_after  timestamptz;
  v_d        date;
  v_m        date;
  v_e        date;
  v_ts_d     timestamptz;
  v_ts_e     timestamptz;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_before   jsonb;
  v_during   jsonb;
  v_after    jsonb;
  v_edge     jsonb;
  v_exp_b_d  integer;
  v_exp_b_m  integer;
  v_exp_a_d    integer;
  v_exp_a_m    integer;
  v_exp_ctrl_d integer;
  v_exp_ctrl_m integer;
BEGIN
  SELECT t_ref, d, m, e, ts_d, ts_e
    INTO v_t_ref, v_d, v_m, v_e, v_ts_d, v_ts_e
    FROM pg_temp.pqa_ctx
   WHERE case_id = 'D';

  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM pg_temp.pqa_assert(
    (SELECT count(*) = 2 FROM public.posts WHERE id IN (c_d1, c_d2) AND reservation_at = v_ts_d)
    AND (v_e = v_d OR (SELECT count(*) = 2 FROM public.posts WHERE id IN (c_e1, c_e2) AND reservation_at = v_ts_e)),
    'D-setup', format('fixture reservation_at mismatch (D=%s, E=%s)', v_d, v_e)
  );

  SELECT count(*)::integer INTO v_exp_b_d
    FROM public.posts
   WHERE user_id = c_subj AND id IN (c_d1, c_d2, c_e1, c_e2)
     AND (reservation_at AT TIME ZONE 'UTC')::date = (v_t_ref AT TIME ZONE 'UTC')::date;
  SELECT count(*)::integer INTO v_exp_b_m
    FROM public.posts
   WHERE user_id = c_subj AND id IN (c_d1, c_d2, c_e1, c_e2)
     AND date_trunc('month', reservation_at AT TIME ZONE 'UTC')
         = date_trunc('month', v_t_ref AT TIME ZONE 'UTC');

  -- Before save (in Session A's open READ COMMITTED tx, seeing newly committed fixtures)
  SELECT r.res INTO v_before
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.admin_post_quota_usage(ARRAY[%L::uuid, %L::uuid])', c_ctrl, c_subj)
    ) AS r(res jsonb);

  -- Session B holds lock 104
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  -- Session A waits at barrier gate (reverse arg order to verify ORDER BY uid)
  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               ARRAY[%L::uuid, %L::uuid] AS uids
      )
      SELECT public.admin_post_quota_usage(g.uids)
        FROM gate g
    $q$, c_lock_key, c_ctrl, c_subj)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(
    v_blocked, 'D-barrier',
    format('Session A (pid %s) was not blocked by Session B (pid %s) on lock %s', v_pid_a, v_pid_b, c_lock_key)
  );

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_subj)
  );

  SELECT r.res INTO v_during
    FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  -- After save (fresh Session A transaction; anchor expectation to its own now())
  PERFORM extensions.dblink_exec('pqa_sess_a', format($s$
    BEGIN;
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = %L;
    SET LOCAL request.jwt.claims = %L;
  $s$, c_admin, json_build_object('sub', c_admin, 'role', 'authenticated')::text));
  SELECT t.ts INTO v_t_after
    FROM extensions.dblink('pqa_sess_a', 'SELECT now()') AS t(ts timestamptz);
  SELECT r.res INTO v_after
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.admin_post_quota_usage(ARRAY[%L::uuid, %L::uuid])', c_ctrl, c_subj)
    ) AS r(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  SELECT count(*)::integer INTO v_exp_a_d
    FROM public.posts
   WHERE user_id = c_subj AND id IN (c_d1, c_d2, c_e1, c_e2)
     AND (reservation_at AT TIME ZONE 'Asia/Kuwait')::date = (v_t_after AT TIME ZONE 'Asia/Kuwait')::date;
  SELECT count(*)::integer INTO v_exp_a_m
    FROM public.posts
   WHERE user_id = c_subj AND id IN (c_d1, c_d2, c_e1, c_e2)
     AND date_trunc('month', reservation_at AT TIME ZONE 'Asia/Kuwait')
         = date_trunc('month', v_t_after AT TIME ZONE 'Asia/Kuwait');

  SELECT count(*)::integer INTO v_exp_ctrl_d
    FROM public.posts p
   WHERE p.user_id = c_ctrl
     AND p.reservation_at IS NOT NULL
     AND p.status IS DISTINCT FROM 'failed'
     AND (p.reservation_at AT TIME ZONE 'UTC')::date = (v_t_after AT TIME ZONE 'UTC')::date;
  SELECT count(*)::integer INTO v_exp_ctrl_m
    FROM public.posts p
   WHERE p.user_id = c_ctrl
     AND p.reservation_at IS NOT NULL
     AND p.status IS DISTINCT FROM 'failed'
     AND date_trunc('month', p.reservation_at AT TIME ZONE 'UTC')
         = date_trunc('month', v_t_after AT TIME ZONE 'UTC');

  RAISE NOTICE 'CASE D (D=%, E=%, exp_before=%/%, exp_after=%/%, exp_ctrl_after=%/%): before=% | during=% | after=%',
    v_d, v_e, v_exp_b_d, v_exp_b_m, v_exp_a_d, v_exp_a_m, v_exp_ctrl_d, v_exp_ctrl_m, v_before, v_during, v_after;

  -- Ordering check: index 0 is c_subj (...0004), index 1 is c_ctrl (...0005)
  PERFORM pg_temp.pqa_assert(
    (v_before -> 0 ->> 'user_id')::uuid = c_subj
    AND (v_before -> 1 ->> 'user_id')::uuid = c_ctrl
    AND (v_before -> 0 -> 'daily' ->> 'used')::integer = v_exp_b_d
    AND (v_before -> 0 -> 'monthly' ->> 'used')::integer = v_exp_b_m
    AND (v_before -> 1 -> 'daily' ->> 'used')::integer = 1
    AND (v_before -> 1 -> 'monthly' ->> 'used')::integer = 1,
    'D-before', format('unexpected before admin_post_quota_usage: %s', v_before)
  );

  -- During barrier: must keep UTC snapshot counts (v_exp_b_d / v_exp_b_m)
  PERFORM pg_temp.pqa_assert(
    (v_during -> 0 ->> 'user_id')::uuid = c_subj
    AND (v_during -> 1 ->> 'user_id')::uuid = c_ctrl
    AND (v_during -> 0 -> 'daily' ->> 'used')::integer = v_exp_b_d
    AND (v_during -> 0 -> 'monthly' ->> 'used')::integer = v_exp_b_m
    AND (v_during -> 1 -> 'daily' ->> 'used')::integer = 1
    AND (v_during -> 1 -> 'monthly' ->> 'used')::integer = 1,
    'D-during', format('stale/mixed snapshot in admin_post_quota_usage: %s (expected %s/%s)',
      v_during, v_exp_b_d, v_exp_b_m)
  );

  -- After save: Kuwait snapshot counts (control user anchored to v_t_after in UTC)
  PERFORM pg_temp.pqa_assert(
    (v_after -> 0 ->> 'user_id')::uuid = c_subj
    AND (v_after -> 1 ->> 'user_id')::uuid = c_ctrl
    AND (v_after -> 0 -> 'daily' ->> 'used')::integer = v_exp_a_d
    AND (v_after -> 0 -> 'monthly' ->> 'used')::integer = v_exp_a_m
    AND (v_after -> 1 -> 'daily' ->> 'used')::integer = v_exp_ctrl_d
    AND (v_after -> 1 -> 'monthly' ->> 'used')::integer = v_exp_ctrl_m,
    'D-after', format('unexpected after admin_post_quota_usage: %s (expected subj=%s/%s ctrl=%s/%s)',
      v_after, v_exp_a_d, v_exp_a_m, v_exp_ctrl_d, v_exp_ctrl_m)
  );

  -- Edge contracts (as admin)
  PERFORM set_config('request.jwt.claim.sub', c_admin::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', c_admin, 'role', 'authenticated')::text, true);

  v_edge := public.admin_post_quota_usage(NULL);
  PERFORM pg_temp.pqa_assert(v_edge = '[]'::jsonb, 'D-null-array', format('NULL array returned %s', v_edge));

  v_edge := public.admin_post_quota_usage(ARRAY[]::uuid[]);
  PERFORM pg_temp.pqa_assert(v_edge = '[]'::jsonb, 'D-empty-array', format('empty array returned %s', v_edge));

  v_edge := public.admin_post_quota_usage(ARRAY[c_ctrl, c_ctrl]);
  PERFORM pg_temp.pqa_assert(
    jsonb_array_length(v_edge) = 2
    AND (v_edge -> 0 ->> 'user_id')::uuid = c_ctrl
    AND (v_edge -> 1 ->> 'user_id')::uuid = c_ctrl,
    'D-duplicates', format('duplicates not preserved: %s', v_edge)
  );

  v_edge := public.admin_post_quota_usage(ARRAY[NULL::uuid, c_ctrl]);
  PERFORM pg_temp.pqa_assert(
    jsonb_array_length(v_edge) = 2
    AND (v_edge -> 0 ->> 'user_id')::uuid = c_ctrl
    AND (v_edge -> 1 ->> 'user_id') IS NULL
    AND (v_edge -> 1 -> 'daily' ->> 'used')::integer = 0
    AND (v_edge -> 1 -> 'monthly' ->> 'used')::integer = 0,
    'D-null-element', format('NULL element mismatch: %s', v_edge)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('D-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_d$;

-- Reservation-based counting even in creation_date mode + non-admin refusal
UPDATE public.app_settings
   SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

DO $case_d_cmode$
DECLARE
  c_admin      constant uuid := 'f1000000-0000-4000-8000-000000000003';
  c_ctrl       constant uuid := 'f1000000-0000-4000-8000-000000000005';
  c_nonadmin   constant uuid := 'f1000000-0000-4000-8000-000000000002';
  v_t_cmode    timestamptz := now();
  v_exp_ctrl_d integer;
  v_exp_ctrl_m integer;
  v_creation_d integer;
  v_creation_m integer;
  v_previous_month timestamptz := (date_trunc('month', v_t_cmode AT TIME ZONE 'UTC')
                                   - interval '1 day') AT TIME ZONE 'UTC';
  v_cmode      jsonb;
  v_err        text;
BEGIN
  -- Share the RPC's transaction clock so the control stays discriminating at UTC boundaries.
  SET LOCAL session_replication_role = 'replica';
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
  VALUES ('f3000000-0000-4000-8000-000000000016', c_ctrl, ARRAY['facebook'], 'scheduled',
          v_previous_month, v_t_cmode, v_previous_month, 2, ARRAY[]::uuid[]);
  SET LOCAL session_replication_role = 'origin';

  PERFORM set_config('request.jwt.claim.sub', c_admin::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', c_admin, 'role', 'authenticated')::text, true);

  SELECT count(*)::integer INTO v_exp_ctrl_d
    FROM public.posts p
   WHERE p.user_id = c_ctrl
     AND p.reservation_at IS NOT NULL
     AND p.status IS DISTINCT FROM 'failed'
     AND (p.reservation_at AT TIME ZONE 'UTC')::date = (v_t_cmode AT TIME ZONE 'UTC')::date;
  SELECT count(*)::integer INTO v_exp_ctrl_m
    FROM public.posts p
   WHERE p.user_id = c_ctrl
     AND p.reservation_at IS NOT NULL
     AND p.status IS DISTINCT FROM 'failed'
     AND date_trunc('month', p.reservation_at AT TIME ZONE 'UTC')
         = date_trunc('month', v_t_cmode AT TIME ZONE 'UTC');

  SELECT count(*) FILTER (WHERE (p.created_at AT TIME ZONE 'UTC')::date
                                  = (v_t_cmode AT TIME ZONE 'UTC')::date),
         count(*) FILTER (WHERE date_trunc('month', p.created_at AT TIME ZONE 'UTC')
                                  = date_trunc('month', v_t_cmode AT TIME ZONE 'UTC'))
    INTO v_creation_d, v_creation_m
    FROM public.posts p
   WHERE p.user_id = c_ctrl
     AND p.status IS DISTINCT FROM 'failed';

  PERFORM pg_temp.pqa_assert(
    v_creation_d <> v_exp_ctrl_d AND v_creation_m <> v_exp_ctrl_m,
    'D-creation-fixture', format('creation counts %s/%s must differ from reservation counts %s/%s for both periods',
      v_creation_d, v_creation_m, v_exp_ctrl_d, v_exp_ctrl_m)
  );

  v_cmode := public.admin_post_quota_usage(ARRAY[c_ctrl]);
  PERFORM pg_temp.pqa_assert(
    (v_cmode -> 0 -> 'daily' ->> 'used')::integer = v_exp_ctrl_d
    AND (v_cmode -> 0 -> 'monthly' ->> 'used')::integer = v_exp_ctrl_m,
    'D-creation-mode', format('admin_post_quota_usage must keep reservation counts in creation_date mode: %s (expected %s/%s)',
      v_cmode, v_exp_ctrl_d, v_exp_ctrl_m)
  );

  -- Non-admin refusal -> 42501
  v_err := NULL;
  BEGIN
    PERFORM set_config('request.jwt.claim.sub', c_nonadmin::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', c_nonadmin, 'role', 'authenticated')::text, true);
    PERFORM public.admin_post_quota_usage(ARRAY[c_ctrl]);
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE;
  END;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM pg_temp.pqa_assert(
    v_err = '42501', 'D-nonadmin',
    format('expected 42501 for non-admin, got %s', coalesce(v_err, '<no error>'))
  );
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_record_failure('D-cmode-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_d_cmode$;

-- ===========================================================================
-- CASE E (S4): TikTok hints (service lock 105, self lock 106)
--   Both original post reservations (tiktok_reserved_account_ids) AND
--   post_tiktok_retry_additions (reserved_at), plus excluded/inactive/foreign/failed
-- ===========================================================================
UPDATE public.app_settings
   SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings
   SET value = '{"enabled":true,"limit":5}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000006'::uuid;

-- Seed TikTok fixtures with pinned reservation_at (replica role bypasses trg_posts_pin_publish_requested_at)
BEGIN;
SET LOCAL session_replication_role = 'replica';

-- 1. Active original TikTok post at 2027-01-31 22:30+00
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, metadata, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES (
  'f3000000-0000-4000-8000-000000000021'::uuid,
  'f1000000-0000-4000-8000-000000000006'::uuid,
  ARRAY['tiktok'],
  'scheduled',
  '2027-01-31 22:30:00+00'::timestamptz,
  jsonb_build_object('selected_account_ids', jsonb_build_array('f2000000-0000-4000-8000-000000000001'::uuid)),
  now(),
  '2027-01-31 22:30:00+00'::timestamptz,
  2,
  ARRAY['f2000000-0000-4000-8000-000000000001'::uuid]
);

-- 2. Active host post on a different day carrying a TikTok retry addition at 2027-01-31 22:30+00
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES (
  'f3000000-0000-4000-8000-000000000022'::uuid,
  'f1000000-0000-4000-8000-000000000006'::uuid,
  ARRAY['facebook'],
  'scheduled',
  '2027-01-20 12:00:00+00'::timestamptz,
  now(),
  '2027-01-20 12:00:00+00'::timestamptz,
  2,
  ARRAY[]::uuid[]
);

-- 3. Failed TikTok post (keeps tiktok_reserved_account_ids, excluded by status IS DISTINCT FROM 'failed')
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, metadata, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES (
  'f3000000-0000-4000-8000-000000000023'::uuid,
  'f1000000-0000-4000-8000-000000000006'::uuid,
  ARRAY['tiktok'],
  'failed',
  '2027-01-31 22:30:00+00'::timestamptz,
  jsonb_build_object('selected_account_ids', jsonb_build_array('f2000000-0000-4000-8000-000000000001'::uuid)),
  now(),
  '2027-01-31 22:30:00+00'::timestamptz,
  2,
  ARRAY['f2000000-0000-4000-8000-000000000001'::uuid]
);

-- 4. Failed post carrying a retry addition at 2027-01-31 22:30+00
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES (
  'f3000000-0000-4000-8000-000000000024'::uuid,
  'f1000000-0000-4000-8000-000000000006'::uuid,
  ARRAY['facebook'],
  'failed',
  '2027-01-20 12:00:00+00'::timestamptz,
  now(),
  '2027-01-20 12:00:00+00'::timestamptz,
  2,
  ARRAY[]::uuid[]
);

SET LOCAL session_replication_role = 'origin';

INSERT INTO public.post_tiktok_retry_additions (post_id, account_id, reserved_at)
VALUES
  (
    'f3000000-0000-4000-8000-000000000022'::uuid,
    'f2000000-0000-4000-8000-000000000001'::uuid,
    '2027-01-31 22:30:00+00'::timestamptz
  ),
  (
    'f3000000-0000-4000-8000-000000000024'::uuid,
    'f2000000-0000-4000-8000-000000000001'::uuid,
    '2027-01-31 22:30:00+00'::timestamptz
  );
COMMIT;

DO $case_e1$
DECLARE
  c_user      constant uuid := 'f1000000-0000-4000-8000-000000000006';
  c_acct_act  constant uuid := 'f2000000-0000-4000-8000-000000000001';
  c_p_orig    constant uuid := 'f3000000-0000-4000-8000-000000000021';
  c_p_retry_h constant uuid := 'f3000000-0000-4000-8000-000000000022';
  c_at        constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  v_pid_a     integer;
  v_pid_b     integer;
  v_blocked   boolean;
  v_svc_dur   jsonb;
  v_svc_aft   jsonb;
  v_svc_ex1   jsonb;
  v_svc_ex2   jsonb;
BEGIN
  PERFORM pg_temp.pqa_assert(
    (SELECT c_acct_act = ANY (tiktok_reserved_account_ids) AND reservation_at = c_at
       FROM public.posts WHERE id = c_p_orig),
    'E-setup', 'original TikTok fixture did not reserve c_acct_act at c_at'
  );

  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  -- E1: post_quota_check_service barrier (lock key 105)
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    'SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), 105)::text'
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), 105) AS held,
               %L::uuid AS uid,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_check_service(g.uid, g.at_ts, NULL)
        FROM gate g
    $q$, c_user, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(v_blocked, 'E1-barrier', 'Session A not blocked by Session B on lock 105');

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_svc_dur FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  SELECT public.post_quota_check_service(c_user, c_at, NULL) INTO v_svc_aft;
  SELECT public.post_quota_check_service(c_user, c_at, c_p_orig) INTO v_svc_ex1;
  SELECT public.post_quota_check_service(c_user, c_at, c_p_retry_h) INTO v_svc_ex2;

  RAISE NOTICE 'CASE E1: svc_dur=% | svc_aft=%', v_svc_dur -> 'tiktok', v_svc_aft -> 'tiktok';

  -- Only active owned account appears (no inactive, no foreign)
  PERFORM pg_temp.pqa_assert(
    jsonb_array_length(v_svc_dur -> 'tiktok') = 1
    AND (v_svc_dur -> 'tiktok' -> 0 ->> 'account_id')::uuid = c_acct_act
    AND (v_svc_dur -> 'tiktok' -> 0 ->> 'limit')::integer = 5
    AND (v_svc_dur -> 'tiktok' -> 0 ->> 'used')::integer = 2
    AND (v_svc_dur ->> 'timezone') = 'UTC',
    'E1-during', format('stale/mixed TikTok hint in service barrier: %s', v_svc_dur)
  );

  PERFORM pg_temp.pqa_assert(
    (v_svc_aft ->> 'timezone') = 'Asia/Kuwait'
    AND (v_svc_aft -> 'tiktok' -> 0 ->> 'used')::integer = 2,
    'E1-after', format('unexpected after TikTok hint: %s', v_svc_aft)
  );

  PERFORM pg_temp.pqa_assert(
    (v_svc_ex1 -> 'tiktok' -> 0 ->> 'used')::integer = 1
    AND (v_svc_ex2 -> 'tiktok' -> 0 ->> 'used')::integer = 1,
    'E1-exclude', format('exclude failed for TikTok hint: ex_orig=%s ex_retry=%s',
      v_svc_ex1 -> 'tiktok', v_svc_ex2 -> 'tiktok')
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('E1-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_e1$;

-- Reset to UTC at top level for E2 (committed before launching dblink sessions)
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000006'::uuid;

DO $case_e2$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000006';
  c_acct_act constant uuid := 'f2000000-0000-4000-8000-000000000001';
  c_at       constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_self_dur jsonb;
  v_self_aft jsonb;
BEGIN
  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  -- E2: post_quota_check_self barrier (lock key 106)
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    'SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), 106)::text'
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', format($s$
    BEGIN;
    SET LOCAL TIME ZONE 'UTC';
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = %L;
    SET LOCAL request.jwt.claims = %L;
  $s$, c_user, json_build_object('sub', c_user, 'role', 'authenticated')::text));

  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), 106) AS held,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_check_self(g.at_ts, NULL)
        FROM gate g
    $q$, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(v_blocked, 'E2-barrier', 'Session A not blocked by Session B on lock 106');

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_self_dur FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  SELECT r.res INTO v_self_aft
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.post_quota_check_self(%L::timestamptz, NULL)', c_at)
    ) AS r(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  RAISE NOTICE 'CASE E2: self_dur=% | self_aft=%', v_self_dur -> 'tiktok', v_self_aft -> 'tiktok';

  PERFORM pg_temp.pqa_assert(
    jsonb_array_length(v_self_dur -> 'tiktok') = 1
    AND (v_self_dur -> 'tiktok' -> 0 ->> 'account_id')::uuid = c_acct_act
    AND (v_self_dur -> 'tiktok' -> 0 ->> 'used')::integer = 2
    AND (v_self_dur ->> 'timezone') = 'UTC',
    'E2-during', format('stale/mixed TikTok hint in self barrier: %s', v_self_dur)
  );

  PERFORM pg_temp.pqa_assert(
    (v_self_aft ->> 'timezone') = 'Asia/Kuwait'
    AND (v_self_aft -> 'tiktok' -> 0 ->> 'used')::integer = 2,
    'E2-after', format('unexpected after self TikTok hint: %s', v_self_aft)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('E2-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_e2$;

-- ===========================================================================
-- CASE F (S5): creation_date mode under barrier (lock key 107, F2 T_ref)
--   Plan counts keep creation_date semantics; TikTok hint stays consistent
--   with the response's snapshot timezone
-- ===========================================================================
-- (a) Enable reservation mode BEFORE inserting TikTok fixture so Rule 2 populates
--     reservation_at and tiktok_reserved_account_ids
UPDATE public.app_settings
   SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings
   SET value = '{"enabled":true,"limit":5}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000006'::uuid;

-- (b) Open Session A FIRST and store its now() in pg_temp.pqa_ctx
SELECT extensions.dblink_exec('pqa_sess_a', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');

INSERT INTO pg_temp.pqa_ctx (case_id, t_ref, d, ts_d)
SELECT 'F',
       t.ts,
       (t.ts AT TIME ZONE 'UTC')::date,
       ((t.ts AT TIME ZONE 'UTC')::date::timestamp + interval '22 hours 30 minutes') AT TIME ZONE 'UTC'
  FROM extensions.dblink('pqa_sess_a', 'SELECT now()') AS t(ts timestamptz)
ON CONFLICT (case_id) DO UPDATE SET
  t_ref = EXCLUDED.t_ref, d = EXCLUDED.d, ts_d = EXCLUDED.ts_d;

-- (c) Insert TikTok fixture at top level with pinned reservation_at and created_at = t_ref
BEGIN;
SET LOCAL session_replication_role = 'replica';
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, metadata, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
SELECT 'f3000000-0000-4000-8000-000000000031'::uuid,
       'f1000000-0000-4000-8000-000000000006'::uuid,
       ARRAY['tiktok'],
       'scheduled',
       c.ts_d,
       jsonb_build_object('selected_account_ids', jsonb_build_array('f2000000-0000-4000-8000-000000000001'::uuid)),
       c.t_ref,
       c.ts_d,
       2,
       ARRAY['f2000000-0000-4000-8000-000000000001'::uuid]
  FROM pg_temp.pqa_ctx c
 WHERE c.case_id = 'F';
SET LOCAL session_replication_role = 'origin';
COMMIT;

-- (d) Switch to creation_date mode AFTER inserting fixture row (committed at top level)
UPDATE public.app_settings
   SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

DO $case_f$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000006';
  c_acct_act constant uuid := 'f2000000-0000-4000-8000-000000000001';
  c_p_cd     constant uuid := 'f3000000-0000-4000-8000-000000000031';
  c_lock_key constant integer := 107;
  v_t_ref    timestamptz;
  v_d        date;
  v_ts_d     timestamptz;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_during   jsonb;
  v_after    jsonb;
  v_exp_tt_b integer;
  v_exp_tt_a integer;
  v_t_after  timestamptz;
BEGIN
  SELECT t_ref, d, ts_d INTO v_t_ref, v_d, v_ts_d
    FROM pg_temp.pqa_ctx
   WHERE case_id = 'F';

  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM pg_temp.pqa_assert(
    (SELECT reservation_at = v_ts_d AND c_acct_act = ANY (tiktok_reserved_account_ids)
       FROM public.posts WHERE id = c_p_cd),
    'F-setup', 'fixture reservation_at / tiktok_reserved_account_ids mismatch for Case F post'
  );

  SELECT (
    SELECT count(*)::integer
      FROM public.posts p
     WHERE p.user_id = c_user
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND p.tiktok_reserved_account_ids IS NOT NULL
       AND c_acct_act = ANY (p.tiktok_reserved_account_ids)
       AND (p.reservation_at AT TIME ZONE 'UTC')::date = (v_t_ref AT TIME ZONE 'UTC')::date
  ) + (
    SELECT count(*)::integer
      FROM public.post_tiktok_retry_additions ra
      JOIN public.posts p ON p.id = ra.post_id
     WHERE p.user_id = c_user
       AND p.status IS DISTINCT FROM 'failed'
       AND ra.account_id = c_acct_act
       AND (ra.reserved_at AT TIME ZONE 'UTC')::date = (v_t_ref AT TIME ZONE 'UTC')::date
  ) INTO v_exp_tt_b;

  -- Session B holds lock 107
  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::uuid AS uid
      )
      SELECT public.post_quota_check_service(g.uid, NULL, NULL)
        FROM gate g
    $q$, c_lock_key, c_user)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(v_blocked, 'F-barrier', 'Session A not blocked by Session B on lock 107');

  PERFORM extensions.dblink_exec('pqa_sess_b',
    format('UPDATE public.profiles SET preferred_timezone = ''Asia/Kuwait'' WHERE id = %L::uuid; COMMIT;', c_user)
  );

  SELECT r.res INTO v_during FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  PERFORM extensions.dblink_exec('pqa_sess_a', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  SELECT t.ts INTO v_t_after
    FROM extensions.dblink('pqa_sess_a', 'SELECT now()') AS t(ts timestamptz);
  SELECT r.res INTO v_after
    FROM extensions.dblink('pqa_sess_a',
      format('SELECT public.post_quota_check_service(%L::uuid, NULL, NULL)', c_user)
    ) AS r(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  SELECT (
    SELECT count(*)::integer
      FROM public.posts p
     WHERE p.user_id = c_user
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND p.tiktok_reserved_account_ids IS NOT NULL
       AND c_acct_act = ANY (p.tiktok_reserved_account_ids)
       AND (p.reservation_at AT TIME ZONE 'Asia/Kuwait')::date = (v_t_after AT TIME ZONE 'UTC')::date
  ) + (
    SELECT count(*)::integer
      FROM public.post_tiktok_retry_additions ra
      JOIN public.posts p ON p.id = ra.post_id
     WHERE p.user_id = c_user
       AND p.status IS DISTINCT FROM 'failed'
       AND ra.account_id = c_acct_act
       AND (ra.reserved_at AT TIME ZONE 'Asia/Kuwait')::date = (v_t_after AT TIME ZONE 'UTC')::date
  ) INTO v_exp_tt_a;

  RAISE NOTICE 'CASE F (exp_tt_before=%, exp_tt_after=%): during=% | after=%',
    v_exp_tt_b, v_exp_tt_a, v_during, v_after;

  PERFORM pg_temp.pqa_assert(
    (v_during ->> 'mode') = 'creation_date'
    AND (v_during ->> 'timezone') = 'UTC'
    AND (v_during -> 'daily' ->> 'used')::integer = (
      SELECT count(*)::integer
        FROM public.posts p
       WHERE p.user_id = c_user
         AND p.created_at >= date_trunc('day', v_t_ref AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    )
    AND (v_during -> 'tiktok' -> 0 ->> 'used')::integer = v_exp_tt_b,
    'F-during', format('creation_date mode TikTok hint inconsistent during barrier: %s (expected %s)',
      v_during -> 'tiktok', v_exp_tt_b)
  );

  PERFORM pg_temp.pqa_assert(
    (v_after ->> 'mode') = 'creation_date'
    AND (v_after ->> 'timezone') = 'Asia/Kuwait'
    AND (v_after -> 'tiktok' -> 0 ->> 'used')::integer = v_exp_tt_a,
    'F-after', format('unexpected after creation_date payload: %s (expected %s)',
      v_after -> 'tiktok', v_exp_tt_a)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('F-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_f$;

-- ===========================================================================
-- CASE G (S1, S4): Concurrent row-commit snapshot test (lock key 108)
--   No timezone change; Session B inserts & commits a new counting post +
--   TikTok retry addition while Session A waits at barrier. Session A must
--   see S0 pre-barrier counts; next statement sees S1 counts.
-- ===========================================================================
UPDATE public.app_settings
   SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings
   SET value = '{"enabled":true,"limit":5}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';
UPDATE public.profiles
   SET preferred_timezone = 'UTC'
 WHERE id = 'f1000000-0000-4000-8000-000000000007'::uuid;

-- Baseline: 1 counting post + 1 retry host post on another day (committed with pinned reservation_at)
BEGIN;
SET LOCAL session_replication_role = 'replica';
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
VALUES
  ('f3000000-0000-4000-8000-000000000041'::uuid, 'f1000000-0000-4000-8000-000000000007'::uuid, ARRAY['facebook'], 'scheduled', '2027-02-10 12:00:00+00'::timestamptz, now(), '2027-02-10 12:00:00+00'::timestamptz, 2, ARRAY[]::uuid[]),
  ('f3000000-0000-4000-8000-000000000043'::uuid, 'f1000000-0000-4000-8000-000000000007'::uuid, ARRAY['facebook'], 'scheduled', '2027-02-01 12:00:00+00'::timestamptz, now(), '2027-02-01 12:00:00+00'::timestamptz, 2, ARRAY[]::uuid[]);
SET LOCAL session_replication_role = 'origin';
COMMIT;

DO $case_g$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000007';
  c_acct     constant uuid := 'f2000000-0000-4000-8000-000000000004';
  c_p2       constant uuid := 'f3000000-0000-4000-8000-000000000042';
  c_p_retry  constant uuid := 'f3000000-0000-4000-8000-000000000043';
  c_at       constant timestamptz := '2027-02-10 12:00:00+00'::timestamptz;
  c_lock_key constant integer := 108;
  v_pid_a    integer;
  v_pid_b    integer;
  v_blocked  boolean;
  v_during   jsonb;
  v_after    jsonb;
BEGIN
  SELECT pid INTO v_pid_a FROM extensions.dblink('pqa_sess_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO v_pid_b FROM extensions.dblink('pqa_sess_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM extensions.dblink_exec('pqa_sess_b', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM 1 FROM extensions.dblink(
    'pqa_sess_b',
    format('SELECT pg_advisory_xact_lock(hashtext(''pqa_barrier''), %s)::text', c_lock_key)
  ) AS t(v text);

  PERFORM extensions.dblink_exec('pqa_sess_a', 'BEGIN; SET LOCAL TIME ZONE ''UTC'';');
  PERFORM extensions.dblink_send_query('pqa_sess_a',
    format($q$
      WITH gate AS MATERIALIZED (
        SELECT pg_advisory_xact_lock(hashtext('pqa_barrier'), %s) AS held,
               %L::uuid AS uid,
               %L::timestamptz AS at_ts
      )
      SELECT public.post_quota_check_service(g.uid, g.at_ts, NULL)
        FROM gate g
    $q$, c_lock_key, c_user, c_at)
  );

  v_blocked := pg_temp.pqa_wait_blocked(v_pid_b, v_pid_a);
  PERFORM pg_temp.pqa_assert(v_blocked, 'G-barrier', 'Session A not blocked by Session B on lock 108');

  -- Session B inserts a new counting post (replica role pins reservation_at) + TikTok retry addition (origin) and commits
  PERFORM extensions.dblink_exec('pqa_sess_b', format($b$
    SET LOCAL session_replication_role = 'replica';
    INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
    VALUES (%L::uuid, %L::uuid, ARRAY['facebook'], 'scheduled', %L::timestamptz, now(), %L::timestamptz, 2, ARRAY[]::uuid[]);
    SET LOCAL session_replication_role = 'origin';
    INSERT INTO public.post_tiktok_retry_additions (post_id, account_id, reserved_at)
    VALUES (%L::uuid, %L::uuid, %L::timestamptz);
    COMMIT;
  $b$, c_p2, c_user, c_at, c_at, c_p_retry, c_acct, c_at));

  SELECT r.res INTO v_during FROM extensions.dblink_get_result('pqa_sess_a') AS r(res jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('pqa_sess_a') AS d(res jsonb);
  PERFORM extensions.dblink_exec('pqa_sess_a', 'COMMIT;');

  SELECT public.post_quota_check_service(c_user, c_at, NULL) INTO v_after;

  RAISE NOTICE 'CASE G: during=(daily=%, tt=%) | after=(daily=%, tt=%)',
    v_during -> 'daily' ->> 'used', v_during -> 'tiktok' -> 0 ->> 'used',
    v_after -> 'daily' ->> 'used', v_after -> 'tiktok' -> 0 ->> 'used';

  PERFORM pg_temp.pqa_assert(
    (v_during -> 'daily' ->> 'used')::integer = 1
    AND (v_during -> 'monthly' ->> 'used')::integer = 2
    AND (v_during -> 'tiktok' -> 0 ->> 'used')::integer = 0,
    'G-during', format('concurrent row commit leaked into S0 snapshot: %s', v_during)
  );

  PERFORM pg_temp.pqa_assert(
    (v_after -> 'daily' ->> 'used')::integer = 2
    AND (v_after -> 'monthly' ->> 'used')::integer = 3
    AND (v_after -> 'tiktok' -> 0 ->> 'used')::integer = 1,
    'G-after', format('next statement did not observe S1 committed rows: %s', v_after)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_rollback_both();
  PERFORM pg_temp.pqa_record_failure('G-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_g$;

-- ===========================================================================
-- CASE H (S4, S5, S7): Quiescent parity & edge cases
-- ===========================================================================
DO $case_h$
DECLARE
  c_user     constant uuid := 'f1000000-0000-4000-8000-000000000008';
  c_user_ext constant uuid := 'f1000000-0000-4000-8000-000000000009';
  c_acct     constant uuid := 'f2000000-0000-4000-8000-000000000005';
  c_p_ok     constant uuid := 'f3000000-0000-4000-8000-000000000051';
  c_p_fail   constant uuid := 'f3000000-0000-4000-8000-000000000052';
  c_p_null   constant uuid := 'f3000000-0000-4000-8000-000000000053';
  c_p_ext    constant uuid := 'f3000000-0000-4000-8000-000000000054';
  c_at       constant timestamptz := '2027-01-31 22:30:00+00'::timestamptz;
  v_res      jsonb;
  v_tz       text;
  v_day      date;
  v_month    date;
BEGIN
  UPDATE public.app_settings
     SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings
     SET value = '{"enabled":true,"limit":5}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  -- Active post + failed post with pinned reservation_at (replica role bypasses trg_posts_pin_publish_requested_at)
  PERFORM set_config('session_replication_role', 'replica', true);
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, metadata, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
  VALUES
    (c_p_ok, c_user, ARRAY['tiktok'], 'scheduled', c_at,
     jsonb_build_object('selected_account_ids', jsonb_build_array(c_acct)), now(), c_at, 2, ARRAY[c_acct]),
    (c_p_fail, c_user, ARRAY['tiktok'], 'failed', c_at,
     jsonb_build_object('selected_account_ids', jsonb_build_array(c_acct)), now(), c_at, 2, ARRAY[c_acct]);
  PERFORM set_config('session_replication_role', 'origin', true);

  -- Rule 7: clear scheduled_at on a pending row (publish_requested_at left NULL) -> reservation_at = NULL
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (c_p_null, c_user, ARRAY['facebook'], 'pending', c_at);
  UPDATE public.posts SET scheduled_at = NULL WHERE id = c_p_null;

  PERFORM pg_temp.pqa_assert(
    (SELECT reservation_at IS NULL FROM public.posts WHERE id = c_p_null),
    'H-setup-null', 'c_p_null should have NULL reservation_at'
  );

  -- Parity vs VOLATILE counters (including exclude)
  UPDATE public.profiles SET preferred_timezone = 'Asia/Kuwait' WHERE id = c_user;
  v_day := (c_at AT TIME ZONE 'Asia/Kuwait')::date;
  v_month := date_trunc('month', c_at AT TIME ZONE 'Asia/Kuwait')::date;
  v_res := public.post_quota_check_service(c_user, c_at, NULL);

  PERFORM pg_temp.pqa_assert(
    (v_res -> 'daily' ->> 'used')::integer = public.post_quota_usage(c_user, v_day, 'daily', NULL)
    AND (v_res -> 'monthly' ->> 'used')::integer = public.post_quota_usage(c_user, v_month, 'monthly', NULL)
    AND (v_res -> 'tiktok' -> 0 ->> 'used')::integer = public.post_tiktok_daily_usage(c_user, c_acct, v_day, NULL),
    'H-parity', format('advisory/VOLATILE parity mismatch: %s', v_res)
  );

  v_res := public.post_quota_check_service(c_user, c_at, c_p_ok);
  PERFORM pg_temp.pqa_assert(
    (v_res -> 'daily' ->> 'used')::integer = 0
    AND (v_res -> 'daily' ->> 'used')::integer = public.post_quota_usage(c_user, v_day, 'daily', c_p_ok)
    AND (v_res -> 'tiktok' -> 0 ->> 'used')::integer = public.post_tiktok_daily_usage(c_user, c_acct, v_day, c_p_ok),
    'H-parity-exclude', format('exclude parity mismatch: %s', v_res)
  );

  -- Timezone fallbacks: NULL, blank, invalid
  FOREACH v_tz IN ARRAY ARRAY[NULL::text, '', '   ', 'Not/A_Real_Zone'] LOOP
    UPDATE public.profiles SET preferred_timezone = v_tz WHERE id = c_user;
    v_res := public.post_quota_check_service(c_user, c_at, NULL);
    PERFORM pg_temp.pqa_assert(
      (v_res ->> 'timezone') = 'UTC' AND (v_res ->> 'timezone_source') = 'default',
      'H-tz-fallback', format('tz=%L returned %s/%s', v_tz, v_res ->> 'timezone', v_res ->> 'timezone_source')
    );
  END LOOP;

  -- Extreme offsets: Pacific/Kiritimati (+14) and Pacific/Niue (-11)
  PERFORM set_config('session_replication_role', 'replica', true);
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, reservation_at, reservation_rule_version, tiktok_reserved_account_ids)
  VALUES (c_p_ext, c_user_ext, ARRAY['facebook'], 'scheduled', c_at, now(), c_at, 2, ARRAY[]::uuid[]);
  PERFORM set_config('session_replication_role', 'origin', true);

  UPDATE public.profiles SET preferred_timezone = 'Pacific/Kiritimati' WHERE id = c_user_ext;
  v_res := public.post_quota_check_service(c_user_ext, c_at, NULL);
  PERFORM pg_temp.pqa_assert(
    (v_res ->> 'timezone') = 'Pacific/Kiritimati'
    AND (v_res -> 'daily' ->> 'day') = '2027-02-01'
    AND (v_res -> 'daily' ->> 'used')::integer = 1
    AND (v_res -> 'monthly' ->> 'month') = '2027-02'
    AND (v_res -> 'monthly' ->> 'used')::integer = 1,
    'H-kiritimati', format('Pacific/Kiritimati mismatch: %s', v_res)
  );

  UPDATE public.profiles SET preferred_timezone = 'Pacific/Niue' WHERE id = c_user_ext;
  v_res := public.post_quota_check_service(c_user_ext, c_at, NULL);
  PERFORM pg_temp.pqa_assert(
    (v_res ->> 'timezone') = 'Pacific/Niue'
    AND (v_res -> 'daily' ->> 'day') = '2027-01-31'
    AND (v_res -> 'daily' ->> 'used')::integer = 1
    AND (v_res -> 'monthly' ->> 'month') = '2027-01'
    AND (v_res -> 'monthly' ->> 'used')::integer = 1,
    'H-niue', format('Pacific/Niue mismatch: %s', v_res)
  );

  -- NULL p_user_id contract
  v_res := public.post_quota_check_service(NULL, c_at, NULL);
  PERFORM pg_temp.pqa_assert(
    (v_res ->> 'allowed')::boolean = false
    AND (v_res ->> 'requested')::integer = 0
    AND (v_res ->> 'limit_source') = 'fallback'
    AND (v_res ->> 'timezone') = 'UTC'
    AND (v_res ->> 'timezone_source') = 'default'
    AND (v_res -> 'daily' ->> 'limit')::integer = 0
    AND (v_res -> 'daily' ->> 'used')::integer = 0
    AND (v_res -> 'monthly' ->> 'limit')::integer = 0
    AND (v_res -> 'monthly' ->> 'used')::integer = 0
    AND (v_res -> 'tiktok') = '[]'::jsonb,
    'H-null-user', format('unexpected NULL user payload: %s', v_res)
  );

EXCEPTION WHEN OTHERS THEN
  PERFORM pg_temp.pqa_record_failure('H-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_h$;

-- ===========================================================================
-- CASE I (S6, S7, F1, F5): Catalog, ACL, volatility, hashes, zero helpers
-- ===========================================================================
DO $case_i$
DECLARE
  v_rec    record;
  v_cat    record;
  v_hash   text;
  v_err    text;
  v_ok     boolean;
  v_public boolean;
  v_acl    text;
BEGIN
  -- 4 advisory RPCs: STABLE, SECURITY DEFINER, supabase_admin, search_path, and explicit ACLs.
  -- Check EXECUTE for PUBLIC, anon, and authenticated on all four, and service_role on post_quota_check_service only.
  FOR v_rec IN
    SELECT * FROM (VALUES
      ('public.post_quota_check_service(uuid,timestamptz,uuid)', false, true),
      ('public.post_quota_check_self(timestamptz,uuid)',         true,  NULL::boolean),
      ('public.post_quota_status(timestamptz,uuid)',             true,  NULL::boolean),
      ('public.admin_post_quota_usage(uuid[])',                  true,  NULL::boolean)
    ) AS t(sig, auth_exec, svc_exec)
  LOOP
    SELECT p.provolatile = 's'
           AND p.prosecdef
           AND pg_get_userbyid(p.proowner) = 'supabase_admin'
           AND p.proconfig = ARRAY['search_path=public, pg_temp']
           AND p.proacl IS NOT NULL,
           EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'),
           p.proacl::text
      INTO v_ok, v_public, v_acl
      FROM pg_catalog.pg_proc p
     WHERE p.oid = v_rec.sig::regprocedure;

    RAISE NOTICE 'CASE I ACL % => proacl=%', v_rec.sig, v_acl;

    PERFORM pg_temp.pqa_assert(
      coalesce(v_ok, false) AND NOT coalesce(v_public, true),
      'I-meta-' || v_rec.sig,
      format('metadata/PUBLIC ACL violation on %s (ok=%s, public_exec=%s, proacl=%s)', v_rec.sig, v_ok, v_public, v_acl)
    );

    PERFORM pg_temp.pqa_assert(
      NOT has_function_privilege('anon', v_rec.sig, 'EXECUTE'),
      'I-anon-' || v_rec.sig, format('anon must not execute %s', v_rec.sig)
    );

    PERFORM pg_temp.pqa_assert(
      has_function_privilege('authenticated', v_rec.sig, 'EXECUTE') = v_rec.auth_exec,
      'I-auth-' || v_rec.sig, format('authenticated EXECUTE mismatch on %s', v_rec.sig)
    );

    IF v_rec.svc_exec IS NOT NULL THEN
      PERFORM pg_temp.pqa_assert(
        has_function_privilege('service_role', v_rec.sig, 'EXECUTE') = v_rec.svc_exec,
        'I-svc-' || v_rec.sig, format('service_role EXECUTE mismatch on %s', v_rec.sig)
      );
    END IF;
  END LOOP;

  -- Actual SET LOCAL ROLE denial probes
  v_err := NULL;
  BEGIN
    SET LOCAL ROLE anon;
    PERFORM public.post_quota_status();
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE;
  END;
  RESET ROLE;
  PERFORM pg_temp.pqa_assert(v_err = '42501', 'I-probe-anon-status', format('anon status err=%s', coalesce(v_err, '<none>')));

  v_err := NULL;
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM public.post_quota_check_service('f1000000-0000-4000-8000-000000000001', now(), NULL);
  EXCEPTION WHEN OTHERS THEN
    v_err := SQLSTATE;
  END;
  RESET ROLE;
  PERFORM pg_temp.pqa_assert(v_err = '42501', 'I-probe-auth-service', format('auth service err=%s', coalesce(v_err, '<none>')));

  -- VOLATILE counters remain VOLATILE with exact post-#731 MD5 hashes
  SELECT md5(pg_get_functiondef(oid)) INTO v_hash
    FROM pg_catalog.pg_proc
   WHERE oid = 'public.post_quota_usage(uuid,date,text,uuid)'::regprocedure
     AND provolatile = 'v';
  PERFORM pg_temp.pqa_assert(
    v_hash = 'ab80865a3772262edd5692773cb07679',
    'I-hash-usage', format('post_quota_usage MD5/volatility mismatch: %s', coalesce(v_hash, '<missing/not volatile>'))
  );

  SELECT md5(pg_get_functiondef(oid)) INTO v_hash
    FROM pg_catalog.pg_proc
   WHERE oid = 'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)'::regprocedure
     AND provolatile = 'v';
  PERFORM pg_temp.pqa_assert(
    v_hash = '826ae6cbcef301ea6e733b57645eb4ee',
    'I-hash-tiktok', format('post_tiktok_daily_usage MD5/volatility mismatch: %s', coalesce(v_hash, '<missing/not volatile>'))
  );

  -- ZERO unintended helper functions (Option B)
  PERFORM pg_temp.pqa_assert(
    NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('post_quota_usage_snapshot', 'post_tiktok_daily_usage_snapshot')
    ),
    'I-no-helpers', 'Option B violated: snapshot helper function exists in public'
  );

  -- F5: can_create_post(uuid) stays VOLATILE, SECURITY INVOKER
  PERFORM pg_temp.pqa_assert(
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = 'public.can_create_post(uuid)'::regprocedure
         AND p.provolatile = 'v'
         AND NOT p.prosecdef
    ),
    'I-can-create-post', 'can_create_post(uuid) must remain VOLATILE SECURITY INVOKER'
  );

  -- Read-only 9-function catalog digest for #759 release manifest verification (F6 / T233)
  FOR v_cat IN
    SELECT concat_ws(
             '|',
             p.proname,
             pg_get_function_identity_arguments(p.oid),
             p.prosecdef,
             pg_get_userbyid(p.proowner),
             (SELECT string_agg(replace(v, 'search_path=', ''), ', ')
                FROM unnest(p.proconfig) v
               WHERE v LIKE 'search_path=%'),
             array_to_string(p.proacl, ','),
             p.provolatile,
             md5(pg_get_functiondef(p.oid)),
             (SELECT count(*)
                FROM pg_catalog.pg_proc q
               WHERE q.proname = p.proname
                 AND q.pronamespace = p.pronamespace)
           ) AS row
      FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN (
         'admin_post_quota_usage',
         'claim_post_processing',
         'post_admit_retry_targets',
         'post_quota_check_self',
         'post_quota_check_service',
         'post_quota_status',
         'post_quota_usage',
         'post_tiktok_daily_usage',
         'posts_admit_reservations'
       )
     ORDER BY p.proname
  LOOP
    RAISE NOTICE 'CASE I CATALOG: %', v_cat.row;
  END LOOP;

EXCEPTION WHEN OTHERS THEN
  RESET ROLE;
  PERFORM pg_temp.pqa_record_failure('I-exception', format('%s: %s', SQLSTATE, SQLERRM));
END $case_i$;

-- ---------------------------------------------------------------------------
-- Cleanup (ALWAYS runs before raising aggregated failures)
-- ---------------------------------------------------------------------------
SELECT pg_temp.pqa_cleanup_fixtures();

-- Verify app_settings restored cleanly
DO $pqa_settings_check$
BEGIN
  PERFORM pg_temp.pqa_assert(
    (SELECT value = '{"mode":"creation_date","public_guard":false}'::jsonb
       FROM public.app_settings WHERE key = 'post_quota_rollout')
    AND (SELECT value = '{"enabled":false,"limit":10}'::jsonb
           FROM public.app_settings WHERE key = 'tiktok_daily_post_cap'),
    'cleanup-settings', 'app_settings were not restored to shipped defaults'
  );
END $pqa_settings_check$;

-- Release session suite lock
DO $pqa_suite_unlock$
BEGIN
  IF NOT pg_advisory_unlock(hashtext('post_quota_advisory_consistency_suite'), 1) THEN
    PERFORM pg_temp.pqa_record_failure('suite-unlock', 'suite advisory lock was not held at teardown');
  END IF;
END $pqa_suite_unlock$;

-- ---------------------------------------------------------------------------
-- Aggregated failure summary
-- ---------------------------------------------------------------------------
DO $pqa_summary$
DECLARE
  v_count   integer;
  v_summary text;
BEGIN
  SELECT count(*),
         string_agg(format('[%s] %s', case_id, detail), E'\n' ORDER BY id)
    INTO v_count, v_summary
    FROM pg_temp.pqa_failures;

  IF v_count > 0 THEN
    RAISE EXCEPTION E'FAIL: post_quota_advisory_consistency failed % check(s):\n%', v_count, v_summary;
  END IF;
END $pqa_summary$;

\echo '=== post_quota_advisory_consistency: ALL CHECKS PASSED ==='
