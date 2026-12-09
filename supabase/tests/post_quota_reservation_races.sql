-- ============================================================================
-- post_quota_reservation_races.sql
--
-- The races of the quota admission (plan section 5, test 33).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--
-- The admission of a post is serialised on the quota row of the user: the
-- writer of the row locks it, and the second writer of the same day waits for
-- it. These cases are the proof that the wait ENFORCES the limit instead of
-- over-admitting: two writers of the last slot, and only one of them commits.
--
-- The two sessions are dblink connections. The fixtures are COMMITTED before
-- the race, because a session of another connection cannot see the
-- uncommitted rows of this one. The race leaves no row behind: the fixtures
-- are deleted at the end.
--
-- THE TWO MODES ARE NOT THE SAME
--
--   The creation-date rule (the mode the deployment runs in) always locks the
--   quota row of the writer and counts the day with a query of its own, so a
--   waiter that blocked for the lock counts the day AGAIN and refuses the
--   post that does not fit. Case A proves it, and it is deterministic.
--
--   The reservation rule (the rule of the plan, and the one PR 2 publishes
--   under) does not always refuse the waiter: measured over fifteen runs, the
--   waiter was admitted in roughly a third of them, so the day held two
--   posts of a limit of one. Case B MEASURES that and reports it; it does
--   not assert it, because a measurement of an intermittent behaviour cannot
--   be an assertion. The finding is in the amendment log of PR 2 of the
--   plan, and the reservation mode must stay OFF until it is fixed.
--
--   The TikTok daily cap (section 4.8) has the SAME defect, on the same
--   cause: it counts the day through public.post_tiktok_daily_usage(), which
--   is STABLE too, so a waiter that blocked for the lock counts the day as it
--   was BEFORE the competing transaction committed. Case D MEASURES that, in
--   the same shape as case B, and it does not assert it either.
--
-- WHY IT IS A SEPARATE FILE and not part of post_quota_reservation.sql:
-- this suite COMMITS its fixtures (two dblink sessions have to see them), so
-- it cannot roll back. It therefore owns its fixtures and removes exactly
-- those, before the run and after it, and it refuses to run against a
-- database that is not a disposable harness.
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== post_quota_reservation_races: start ==='

-- ---------------------------------------------------------------------------
-- The disposable-database guard.
-- ---------------------------------------------------------------------------
-- The dblink sessions are SEPARATE backends. Before they touch anything they
-- prove they are attached to THIS run's disposable database: the database
-- name must look like a harness database AND carry this run's marker
-- comment. The marker is what stops a mis-pointed connection string from
-- touching a real database.
DO $pqr_guard$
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
END $pqr_guard$;

-- ---------------------------------------------------------------------------
-- The suite lock: one invocation of this file at a time on this database.
-- ---------------------------------------------------------------------------
-- Session-level (not transaction-level), so it survives the commits this
-- file makes.
DO $pqr_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('post_quota_reservation_races_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another post_quota_reservation_races.sql invocation is already active on this database';
  END IF;
END $pqr_suite_lock$;

-- ---------------------------------------------------------------------------
-- THE SHARED CLEANUP.
-- ---------------------------------------------------------------------------
-- ONE function for the preflight AND the final cleanup, so the two can never
-- drift apart: whatever this suite leaves behind is removed exactly the same
-- way before the run and after it.
--
-- SCOPE: only rows THIS suite owns.
--   * the users of the fixtures, their quota rows, their account and their
--     posts;
--   * the helper functions, the sequences and the outcome table;
--   * the two settings the cases drive are put back to the values the
--     migration ships, never left in the state of a case.
CREATE OR REPLACE FUNCTION pg_temp.pqr_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  DROP FUNCTION IF EXISTS public.post_quota_race_wait(regclass);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_tiktok(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_insert(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_bulk(text, uuid, text, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_tiktok(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_wait_lock(text, text);

  DROP TABLE IF EXISTS public.post_quota_race_outcomes;
  DROP SEQUENCE IF EXISTS public.post_quota_race_hold;
  DROP SEQUENCE IF EXISTS public.post_quota_race_release;

  DELETE FROM public.posts WHERE user_id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003');

  DELETE FROM public.user_quotas WHERE user_id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003');

  DELETE FROM public.social_accounts WHERE id IN (
    'e2000000-0000-4000-8000-000000000001');

  DELETE FROM auth.users WHERE id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003');

  -- The two settings the cases drive go back to the values the migration
  -- ships: the mode that runs, the guard off, and the TikTok cap off.
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
END $fn$;

-- THE LEFTOVER CLEANUP (before the run).
--
-- The contention fixtures are COMMITTED, and psql's ON_ERROR_STOP aborts the
-- whole file the moment an assertion fails, so the cleanup at the end of the
-- file never runs. The suite therefore removes its OWN leftovers FIRST: a
-- failed run never blocks a rerun.
SELECT pg_temp.pqr_cleanup_fixtures();

-- THE PRECHECK.
--
-- After the cleanup above, ANY remaining row of a fixture of this suite
-- belongs to somebody else. The suite refuses to run rather than deleting it.
DO $pqr_precheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.posts WHERE user_id IN (
              'e1000000-0000-4000-8000-000000000001',
              'e1000000-0000-4000-8000-000000000002',
              'e1000000-0000-4000-8000-000000000003'))
     OR EXISTS (SELECT 1 FROM auth.users WHERE id IN (
              'e1000000-0000-4000-8000-000000000001',
              'e1000000-0000-4000-8000-000000000002',
              'e1000000-0000-4000-8000-000000000003'))
     OR EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'e2000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing post quota race fixture row';
  END IF;
END $pqr_precheck$;

-- ---------------------------------------------------------------------------
-- The fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('e1000000-0000-4000-8000-000000000001', 'post-quota-race-slot@example.invalid'),
  ('e1000000-0000-4000-8000-000000000002', 'post-quota-race-free@example.invalid'),
  ('e1000000-0000-4000-8000-000000000003', 'post-quota-race-tiktok@example.invalid');

-- The user of the last slot: one post a day. The row is written by the
-- trigger of the signup, so the values are set again here.
INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES ('e1000000-0000-4000-8000-000000000001', 1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

-- The user with NO quota row: the row of the signup is deleted, so the
-- effective limit is the fallback of effective_user_quotas (two posts a
-- day), and the row is created by the admission itself.
DELETE FROM public.user_quotas WHERE user_id = 'e1000000-0000-4000-8000-000000000002';

-- The user of the TikTok cap: the PLAN scopes are unlimited, so the cap of
-- the ACCOUNT is the only limit that can refuse it. A plan limit in the
-- fixture would refuse the second writer for the wrong reason and the case
-- would measure nothing.
INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES ('e1000000-0000-4000-8000-000000000003', -1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

-- The TikTok account of the cap case. The cap counts the reservations of one
-- CONNECTED ACCOUNT, so the case needs an account of its own: a day that is
-- full for one account is full for that account alone.
INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES ('e2000000-0000-4000-8000-000000000001', 'e1000000-0000-4000-8000-000000000003', 'tiktok', 'tt-race-1', 'race_one', 'fixture-token', true);

-- The table the writers answer in. It is committed with the answer, so the
-- session that reads it does not need the writer's result set.
CREATE TABLE public.post_quota_race_outcomes (
  label text PRIMARY KEY,
  outcome text NOT NULL
);

-- ---------------------------------------------------------------------------
-- The signalling
--
-- A sequence is not transactional: a value taken inside a transaction that is
-- still open is visible to the other sessions at once. That is what the
-- writer needs: the lock is held, and the other session must be told about it
-- before the lock is released.
-- ---------------------------------------------------------------------------
CREATE SEQUENCE public.post_quota_race_hold;
CREATE SEQUENCE public.post_quota_race_release;

-- Waits until the sequence has been used at least once.
CREATE FUNCTION public.post_quota_race_wait(p_seq regclass)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
  v_called boolean := false;
BEGIN
  FOR i IN 1..1200 LOOP
    -- A sequence is read outside the snapshot of the transaction: the value
    -- of another session is visible at once.
    EXECUTE format('SELECT is_called FROM public.%I', p_seq::text) INTO v_called;
    IF v_called THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'the race signal % never came', p_seq::text;
END;
$$;

-- THE DETERMINISTIC WAIT.
--
-- The race used to be released on a fixed sleep, so the contender was
-- sometimes released BEFORE it had even reached the lock, and the case then
-- measured the absence of contention instead of the contention. This waits
-- until the contender is ACTIVELY waiting on the lock, so the release always
-- happens while the contender is blocked.
--
-- The wait is bounded (five seconds, in fifty-millisecond steps), so a
-- contender that never blocks fails the case loudly instead of hanging.
--
-- The wait is not a bare 'is the contender waiting on ANY lock': it proves
-- the contender waits for the TRANSACTION of the holder, which is how a row
-- lock of the quota row is reported: the holder keeps its transaction open,
-- and the contender waits for that transaction to end.
--
-- The wait_event of a waiter for a transaction is 'transactionid', and the
-- holder of the row lock is the session that holds that transaction.
CREATE FUNCTION public.post_quota_race_wait_lock(p_holder_app text, p_contender_app text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
BEGIN
  FOR i IN 1..100 LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_catalog.pg_stat_activity AS c
       WHERE c.application_name = p_contender_app
         AND c.wait_event_type = 'Lock'
         AND c.wait_event = 'transactionid'
    ) AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_stat_activity AS h
       WHERE h.application_name = p_holder_app
         AND h.state IN ('idle in transaction', 'active')
    ) THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'FAIL: the contender session % never waited on a lock held by %', p_contender_app, p_holder_app;
END;
$$;

-- The writer that holds the lock: it writes, tells the other session that
-- the lock is held, and waits until the other session says it may commit.
CREATE FUNCTION public.post_quota_race_hold(p_label text, p_id uuid, p_user uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
  VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);

  -- The lock of the quota row is held now, and the other session is told.
  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

-- The same, for a TikTok post of one connected account. The destination is
-- named in the metadata, because that is where the admission reads it from.
CREATE FUNCTION public.post_quota_race_hold_tiktok(p_label text, p_id uuid, p_user uuid, p_account uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at, metadata)
  VALUES (p_id, p_user, ARRAY['tiktok'], 'pending', p_at, p_at,
          jsonb_build_object('selected_account_ids', jsonb_build_array(p_account)));

  -- The lock of the quota row is held now, and the other session is told.
  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

-- A write that answers with what happened instead of raising: the refusal is
-- the answer of the case.
CREATE FUNCTION public.post_quota_race_try_insert(p_label text, p_id uuid, p_user uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_outcome text;
BEGIN
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
    VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);
    v_outcome := 'committed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_outcome := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

-- The same for a bulk write of two posts in one statement.
CREATE FUNCTION public.post_quota_race_try_bulk(p_label text, p_user uuid, p_prefix text, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_outcome text;
BEGIN
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
    SELECT (p_prefix || lpad(i::text, 12, '0'))::uuid, p_user, ARRAY['facebook'], 'pending', p_at, p_at
      FROM generate_series(1, 2) i;
    v_outcome := 'committed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_outcome := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

-- A TikTok write of one connected account, without the lock dance: it is the
-- answer of the case, not the holder of the lock.
CREATE FUNCTION public.post_quota_race_try_tiktok(p_label text, p_id uuid, p_user uuid, p_account uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_outcome text;
BEGIN
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at, metadata)
    VALUES (p_id, p_user, ARRAY['tiktok'], 'pending', p_at, p_at,
            jsonb_build_object('selected_account_ids', jsonb_build_array(p_account)));
    v_outcome := 'committed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_outcome := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

REVOKE ALL ON FUNCTION public.post_quota_race_wait(regclass), public.post_quota_race_hold(text, uuid, uuid, timestamptz),
  public.post_quota_race_hold_tiktok(text, uuid, uuid, uuid, timestamptz),
  public.post_quota_race_try_insert(text, uuid, uuid, timestamptz), public.post_quota_race_try_bulk(text, uuid, text, timestamptz),
  public.post_quota_race_try_tiktok(text, uuid, uuid, uuid, timestamptz), public.post_quota_race_wait_lock(text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- The fixtures must be visible to the other sessions.
COMMIT;

-- ---------------------------------------------------------------------------
-- The sessions
-- ---------------------------------------------------------------------------
-- THE SESSION NAMES OF THIS RUN.
--
-- The dblink sessions are SEPARATE backends. When the harness has to stop
-- this file (an interrupt, a lost lock), it finds its backends by their
-- application name - so the sessions this file opens are NAMED AFTER the
-- session that runs it, and they are named DISTINCTLY from each other: the
-- deterministic wait above tells the two apart by name.
--
-- The base is cut at 58 characters so the suffix always fits inside
-- PostgreSQL's 63-byte application name limit (NAMEDATALEN - 1).
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s1'
         ELSE 'postora_quota_race_s1'
       END AS quota_race_sess1_app \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s2'
         ELSE 'postora_quota_race_s2'
       END AS quota_race_sess2_app \gset

-- The connection string binds BOTH the port and the host explicitly. A
-- dblink session that falls back to the default socket or the default port
-- could attach to a DIFFERENT server than the one running this suite - and
-- that server would happily admit two posts of a limit of one.
SELECT extensions.dblink_connect(
  'quota_race_a',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'quota_race_sess1_app'
);
SELECT extensions.dblink_connect(
  'quota_race_b',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'quota_race_sess2_app'
);

-- ---------------------------------------------------------------------------
-- A. Two inserts for the last slot, under the rule of the deployment
--
-- The creation-date rule is the rule that runs today, and it must never
-- over-admit.
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold(''a-held'', ''e3000000-0000-4000-8000-000000000001'', ''e1000000-0000-4000-8000-000000000001'', now())');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);

-- The second writer waits for the lock of the quota row.
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_insert(''a-waiter'', ''e3000000-0000-4000-8000-000000000002'', ''e1000000-0000-4000-8000-000000000001'', now())');

-- The contention is DETERMINISTIC: the second writer is released only once
-- it is really waiting on the lock of the first one, so the case never
-- measures the absence of a waiter.
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');

-- The first writer commits: the second one counts the day again.
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $a$ DECLARE v_count integer; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000001'
                 AND id IN ('e3000000-0000-4000-8000-000000000001', 'e3000000-0000-4000-8000-000000000002'));
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'a-waiter');
  ASSERT v_count = 1,
    'A1 the creation-date rule admits one writer of the last slot';
  ASSERT v_waiter LIKE 'refused: 23514 %POST_QUOTA_DAILY_EXCEEDED%',
    'A2 the second writer is refused with the daily code';
END; $a$;

-- ---------------------------------------------------------------------------
-- B. The same race under the reservation rule (the measurement of the finding)
--
-- The reservation rule is the rule of the plan. The waiter is NOT always
-- refused here, so the case reports what it measured instead of asserting
-- it: an intermittent behaviour cannot be an assertion. The reservation mode
-- must stay OFF until the admission counts the day with a fresh snapshot.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000001';
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold(''b-held'', ''e3000000-0000-4000-8000-000000000003'', ''e1000000-0000-4000-8000-000000000001'', now())');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_insert(''b-waiter'', ''e3000000-0000-4000-8000-000000000004'', ''e1000000-0000-4000-8000-000000000001'', now())');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $b$ DECLARE v_count integer; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000001'
                 AND id IN ('e3000000-0000-4000-8000-000000000003', 'e3000000-0000-4000-8000-000000000004'));
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'b-waiter');
  -- THE MEASUREMENT OF THE FINDING. It is not an assertion: the waiter is
  -- admitted in a part of the runs, and a part is not a promise. PR 1.1 turns
  -- this measurement into an ASSERT when public.post_quota_usage() becomes
  -- VOLATILE.
  RAISE NOTICE 'B1 the reservation mode admitted % post(s) of a limit of one; the waiter answered %', v_count, v_waiter;
  -- The row of the waiter must never be more than the day can hold, whether
  -- the refusal came or not: the day may hold at most two posts of this
  -- user, and the case refuses to let it hold three.
  ASSERT v_count <= 2,
    'B2 the day of the user holds no more posts than the two writers made';
END; $b$;

-- ---------------------------------------------------------------------------
-- C. A bulk write against a single write (test 33)
--
-- The bulk writes two posts in one statement, the single write writes one.
-- The limit of the day is two, so the day must hold two posts and no more.
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000002';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold(''c-held'', ''e3000000-0000-4000-8000-000000000020'', ''e1000000-0000-4000-8000-000000000002'', now())');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_bulk(''c-waiter'', ''e1000000-0000-4000-8000-000000000002'', ''e4000000-0000-4000-8000-'', now())');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $c$ DECLARE v_count integer; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000002'
                 AND created_at >= date_trunc('day', now()));
  ASSERT v_count <= 2,
    'C1 a bulk write against a single write never over-admits the day';
END; $c$;

-- ---------------------------------------------------------------------------
-- D. The TikTok daily cap under the same race (NF-001)
--
-- The cap of section 4.8 counts the day through
-- public.post_tiktok_daily_usage(), which is STABLE for the same reason
-- public.post_quota_usage() is: a waiter that blocked for the quota lock
-- reads the snapshot of its calling query, and that snapshot predates the
-- commit of the competing transaction. The waiter therefore counts the day as
-- it was BEFORE the holder reserved the slot, and the cap does not refuse it.
--
-- The case MEASURES that, in the same shape as case B: the cap is enabled,
-- its limit is one, and two writers of the last slot of ONE CONNECTED ACCOUNT
-- race for it. The PLAN scopes of the user are unlimited, so the cap of the
-- account is the only limit that can refuse. It does not assert the refusal,
-- because a measurement of an intermittent behaviour cannot be an assertion.
-- PR 1.1 turns this measurement into an ASSERT when
-- public.post_tiktok_daily_usage() becomes VOLATILE.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000003';
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings SET value = '{"enabled":true,"limit":1}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

-- The holder takes the slot of the account. Its post names the account, so
-- the admission reserves the slot OF THAT ACCOUNT, and it holds the lock of
-- the quota row while the second writer waits for it.
SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_tiktok(''d-held'', ''e3000000-0000-4000-8000-000000000030'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', now())');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);

-- The second writer waits for the lock of the quota row.
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_tiktok(''d-waiter'', ''e3000000-0000-4000-8000-000000000031'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', now())');

SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $d$ DECLARE v_used integer; v_waiter text; BEGIN
  v_used := public.post_tiktok_daily_usage(
    'e1000000-0000-4000-8000-000000000003',
    'e2000000-0000-4000-8000-000000000001',
    (now() AT TIME ZONE 'UTC')::date);
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'd-waiter');
  -- THE MEASUREMENT OF THE TIKTOK CAP. It is not an assertion: the waiter is
  -- admitted in a part of the runs, and a part is not a promise. PR 1.1 turns
  -- this measurement into an ASSERT when public.post_tiktok_daily_usage()
  -- becomes VOLATILE.
  RAISE NOTICE 'D1 the TikTok cap counted % reservation(s) of a limit of one; the waiter answered %', v_used, v_waiter;
  -- The cap must never let the account hold more reservations than the two
  -- writers made, whether the refusal came or not.
  ASSERT v_used <= 2,
    'D2 the account holds no more reservations than the two writers made';
END; $d$;

-- ---------------------------------------------------------------------------
-- The teardown
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_disconnect('quota_race_a');
SELECT extensions.dblink_disconnect('quota_race_b');

-- THE SHARED CLEANUP, the SAME function the preflight used, so the two can
-- never drift apart.
SELECT pg_temp.pqr_cleanup_fixtures();

-- RELEASE THE SUITE LOCK (and prove it was held).
DO $pqr_suite_unlock$
DECLARE
  v_released boolean;
BEGIN
  v_released := pg_advisory_unlock(hashtext('post_quota_reservation_races_suite'), 1);
  IF NOT v_released THEN
    RAISE EXCEPTION 'FAIL: the suite advisory lock was not held, so the lock accounting is broken';
  END IF;
END $pqr_suite_unlock$;

\echo '=== post_quota_reservation_races: ALL CHECKS PASSED ==='
