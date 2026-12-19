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
-- WHAT PR 1.1 CHANGED HERE
--
--   Cases B and D were MEASUREMENTS: the waiter was admitted in a part of the
--   runs, so the suite reported what it saw and asserted only an upper bound.
--   They are ASSERTIONS now: the admission counts the bucket with a fresh
--   snapshot, so a waiter that blocked for the lock always counts the day
--   again and always refuses.
--
--   Four transition cases were added, because a fixed limit was never the
--   failure that mattered: the rule that decides is the rule in force when the
--   lock is GRANTED, and the cases below change the rule while the waiter is
--   blocked.
--     B5  the daily limit falls from 2 to 1 while the waiter is blocked;
--     D5  the TikTok cap falls from 2 to 1 while the waiter is blocked;
--     E   the TikTok cap is switched OFF while a retry waits for the lock;
--     E5  the TikTok cap is switched ON over a full day while a retry waits,
--         and the retry is refused with NOTHING recorded.
--
--   The two retry cases (E and E5) fill the CURRENT local day of the retry's
--   account, because a retry counts the day of its own statement: a holder
--   whose post sat on tomorrow would leave today empty, and a stale cap of
--   one would then still accept the retry, so the case would prove nothing.
--   The holder therefore writes into noon of the CURRENT UTC day, after a
--   guard that waits out the last half-minute of the day, so the run cannot
--   straddle a midnight between the fixture and the retry's own day.
--
--   Case F covers the timezone: the profile zone changes while the waiter is
--   blocked, and the bucket the waiter moves a post into is the bucket of the
--   NEW zone.
--
--   The target instant of every reservation case is computed ONCE and handed
--   to both sessions, so a UTC midnight that ticks during the run cannot put
--   the two writers in different buckets. The contention is proved with
--   pg_blocking_pids: the holder is the backend that actually blocks the
--   contender, not merely a backend that is idle in a transaction.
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
--   * the system_logs rows the suite's own refusals wrote: exactly the
--     post_admit_retry_targets refusal of the E5 fixture post, matched by
--     the fixture user and the fixture post id, never by reason or date
--     alone;
--   * the helper functions, the sequences and the outcome table;
--   * the two settings the cases drive are put back to the values the
--     migration ships, never left in the state of a case.
CREATE OR REPLACE FUNCTION pg_temp.pqr_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  DROP FUNCTION IF EXISTS public.post_quota_race_wait(regclass);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_tiktok(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_lower_day(text, uuid, uuid, timestamptz, integer);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_tiktok_lower_cap(text, uuid, uuid, uuid, timestamptz, integer);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_tiktok_disable_cap(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_tiktok_enable_cap(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_hold_lock_tz(text, uuid, text);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_insert(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_bulk(text, uuid, text, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_tiktok(text, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_retry(text, uuid, uuid, uuid);
  DROP FUNCTION IF EXISTS public.post_quota_race_try_move(text, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_race_wait_lock(text, text);

  DROP TABLE IF EXISTS public.post_quota_race_outcomes;
  DROP SEQUENCE IF EXISTS public.post_quota_race_hold;
  DROP SEQUENCE IF EXISTS public.post_quota_race_release;

  DELETE FROM public.posts WHERE user_id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003',
    'e1000000-0000-4000-8000-000000000004');

  DELETE FROM public.user_quotas WHERE user_id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003',
    'e1000000-0000-4000-8000-000000000004');

  DELETE FROM public.social_accounts WHERE id IN (
    'e2000000-0000-4000-8000-000000000001');

  -- The refusal logs the suite's OWN calls wrote. The E5 retry is the only
  -- call of this suite that can be refused with a log row (case E is
  -- accepted, and no case calls the claim), so the match carries the fixture
  -- user, the source and the fixture post id of both retry fixtures: a log
  -- of a real post, or of a run nobody owns, is never touched.
  DELETE FROM public.system_logs
   WHERE source = 'post_admit_retry_targets'
     AND user_id IN (
       'e1000000-0000-4000-8000-000000000001',
       'e1000000-0000-4000-8000-000000000002',
       'e1000000-0000-4000-8000-000000000003',
       'e1000000-0000-4000-8000-000000000004')
     AND (metadata ->> 'post_id') IN (
       'e3000000-0000-4000-8000-000000000034',
       'e3000000-0000-4000-8000-000000000036');

  DELETE FROM auth.users WHERE id IN (
    'e1000000-0000-4000-8000-000000000001',
    'e1000000-0000-4000-8000-000000000002',
    'e1000000-0000-4000-8000-000000000003',
    'e1000000-0000-4000-8000-000000000004');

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
              'e1000000-0000-4000-8000-000000000003',
              'e1000000-0000-4000-8000-000000000004'))
     OR EXISTS (SELECT 1 FROM auth.users WHERE id IN (
              'e1000000-0000-4000-8000-000000000001',
              'e1000000-0000-4000-8000-000000000002',
              'e1000000-0000-4000-8000-000000000003',
              'e1000000-0000-4000-8000-000000000004'))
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
  ('e1000000-0000-4000-8000-000000000003', 'post-quota-race-tiktok@example.invalid'),
  ('e1000000-0000-4000-8000-000000000004', 'post-quota-race-timezone@example.invalid');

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

-- The user of the timezone case: one post a day, and the profile zone is the
-- thing the holder changes while the waiter is blocked.
INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES ('e1000000-0000-4000-8000-000000000004', 1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

UPDATE public.profiles SET preferred_timezone = 'UTC'
 WHERE id = 'e1000000-0000-4000-8000-000000000004';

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
-- measured the absence of contention instead of the contention.
--
-- The wait proves the ACTUAL BLOCKER: the holder must be one of the backends
-- pg_blocking_pids reports for the contender. A backend that is merely idle in
-- a transaction is not proof that it is the one holding the contender up.
--
-- The wait is bounded (five seconds, in fifty-millisecond steps), so a
-- contender that never blocks fails the case loudly instead of hanging.
CREATE FUNCTION public.post_quota_race_wait_lock(p_holder_app text, p_contender_app text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
  v_contender_pid integer;
  v_holder_pid integer;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT c.pid INTO v_contender_pid
      FROM pg_catalog.pg_stat_activity c
     WHERE c.application_name = p_contender_app;

    SELECT h.pid INTO v_holder_pid
      FROM pg_catalog.pg_stat_activity h
     WHERE h.application_name = p_holder_app
       AND h.state IN ('idle in transaction', 'active');

    IF v_contender_pid IS NOT NULL AND v_holder_pid IS NOT NULL
       AND v_holder_pid = ANY (pg_catalog.pg_blocking_pids(v_contender_pid)) THEN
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

-- The holder of the TRANSITION cases: it takes its slot under the limit that
-- is in force, and then LOWERS the limit while the waiter is blocked. The
-- waiter must be judged by the limit that is committed when its lock is
-- granted, not by the one that was in force when its statement began.
CREATE FUNCTION public.post_quota_race_hold_lower_day(p_label text, p_id uuid, p_user uuid, p_at timestamptz, p_limit integer)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
  VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);

  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  UPDATE public.user_quotas SET max_posts_per_day = p_limit WHERE user_id = p_user;

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

CREATE FUNCTION public.post_quota_race_hold_tiktok_lower_cap(p_label text, p_id uuid, p_user uuid, p_account uuid, p_at timestamptz, p_limit integer)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at, metadata)
  VALUES (p_id, p_user, ARRAY['tiktok'], 'pending', p_at, p_at,
          jsonb_build_object('selected_account_ids', jsonb_build_array(p_account)));

  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  UPDATE public.app_settings
     SET value = jsonb_build_object('enabled', true, 'limit', p_limit)
   WHERE key = 'tiktok_daily_post_cap';

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

-- The holder of the RETRY transition: it takes the slot of the account and
-- then switches the cap OFF while the retry waits. A retry that read the cap
-- before the lock must not be refused by a cap that is no longer enforced.
CREATE FUNCTION public.post_quota_race_hold_tiktok_disable_cap(p_label text, p_id uuid, p_user uuid, p_account uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at, metadata)
  VALUES (p_id, p_user, ARRAY['tiktok'], 'pending', p_at, p_at,
          jsonb_build_object('selected_account_ids', jsonb_build_array(p_account)));

  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  UPDATE public.app_settings SET value = '{"enabled":false,"limit":1}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

-- The holder of the RETRY raise: it takes the slot of the account while the
-- cap is OFF, and then switches the cap ON with a limit of ONE while the
-- retry waits. A retry that read the cap before the lock judges its new
-- destination by a cap that was never in force when its lock was granted,
-- and admits over a day that the fresh read proves full.
CREATE FUNCTION public.post_quota_race_hold_tiktok_enable_cap(p_label text, p_id uuid, p_user uuid, p_account uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at, metadata)
  VALUES (p_id, p_user, ARRAY['tiktok'], 'pending', p_at, p_at,
          jsonb_build_object('selected_account_ids', jsonb_build_array(p_account)));

  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  UPDATE public.app_settings SET value = '{"enabled":true,"limit":1}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  INSERT INTO public.post_quota_race_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

-- The holder of the TIMEZONE case: it takes no post at all, it only holds the
-- quota row of the user and changes the profile zone while the waiter is
-- blocked on that row.
CREATE FUNCTION public.post_quota_race_hold_lock_tz(p_label text, p_user uuid, p_tz text)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM public.user_quotas WHERE user_id = p_user FOR UPDATE;

  PERFORM nextval('public.post_quota_race_hold');
  PERFORM public.post_quota_race_wait('public.post_quota_race_release'::regclass);

  UPDATE public.profiles SET preferred_timezone = p_tz WHERE id = p_user;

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

-- The retry admission of a new destination: it answers with the object the
-- function returns, so the case can read the reason as the caller sees it.
CREATE FUNCTION public.post_quota_race_try_retry(p_label text, p_post uuid, p_user uuid, p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.post_admit_retry_targets(p_post, p_user, ARRAY[p_account]);
  INSERT INTO public.post_quota_race_outcomes (label, outcome) VALUES (p_label, v_result::text);
  RETURN v_result::text;
END;
$$;

-- A reschedule of one row: the case of the timezone.
CREATE FUNCTION public.post_quota_race_try_move(p_label text, p_post uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_outcome text;
BEGIN
  BEGIN
    UPDATE public.posts SET scheduled_at = p_at WHERE id = p_post;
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
  public.post_quota_race_hold_lower_day(text, uuid, uuid, timestamptz, integer),
  public.post_quota_race_hold_tiktok_lower_cap(text, uuid, uuid, uuid, timestamptz, integer),
  public.post_quota_race_hold_tiktok_disable_cap(text, uuid, uuid, uuid, timestamptz),
  public.post_quota_race_hold_tiktok_enable_cap(text, uuid, uuid, uuid, timestamptz),
  public.post_quota_race_hold_lock_tz(text, uuid, text),
  public.post_quota_race_try_insert(text, uuid, uuid, timestamptz), public.post_quota_race_try_bulk(text, uuid, text, timestamptz),
  public.post_quota_race_try_tiktok(text, uuid, uuid, uuid, timestamptz),
  public.post_quota_race_try_retry(text, uuid, uuid, uuid),
  public.post_quota_race_try_move(text, uuid, timestamptz),
  public.post_quota_race_wait_lock(text, text)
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

-- THE TARGET INSTANT, COMPUTED ONCE.
--
-- Noon of the UTC day after the one this run started in. Both sessions of a
-- case receive the SAME instant, so a UTC midnight that ticks while the file
-- runs cannot put the two writers in different buckets, and the bucket is a
-- day the run cannot leave behind.
SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '36 hours')::text
       AS pqr_target \gset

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
-- the first one is really the backend that blocks it.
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
-- B. The same race under the reservation rule
--
-- PR 1.1 turns the measurement of PR 2 into an assertion: the counter is
-- VOLATILE, so the waiter that blocked for the lock counts the day with a
-- fresh snapshot and the second writer of the last slot is always refused.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000001';
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold(''b-held'', ''e3000000-0000-4000-8000-000000000003'', ''e1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_insert(''b-waiter'', ''e3000000-0000-4000-8000-000000000004'', ''e1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $b$ DECLARE v_count integer; v_used integer; v_holder text; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000001'
                 AND id IN ('e3000000-0000-4000-8000-000000000003', 'e3000000-0000-4000-8000-000000000004'));
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'b-held');
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'b-waiter');
  -- The bucket of the case, read from the row the holder committed, so
  -- the assertion does not depend on a psql variable (which is not
  -- interpolated inside a dollar-quoted block) nor on the clock.
  v_used := public.post_quota_usage('e1000000-0000-4000-8000-000000000001',
                                    (SELECT (reservation_at AT TIME ZONE 'UTC')::date
                                       FROM public.posts
                                      WHERE id = 'e3000000-0000-4000-8000-000000000003'), 'daily');

  ASSERT v_holder = 'committed',
    'B1 the holder of the last slot commits: ' || coalesce(v_holder, '<none>');
  ASSERT v_waiter LIKE 'refused: 23514 %POST_QUOTA_DAILY_EXCEEDED%',
    'B2 the waiter of the last slot is refused with the daily code: ' || coalesce(v_waiter, '<none>');
  ASSERT v_count = 1,
    'B3 the day holds exactly one committed post of a limit of one, and not ' || v_count;
  ASSERT v_used = 1,
    'B4 the bucket of the day counts exactly one reservation after both transactions committed, and not ' || v_used;
END; $b$;

-- ---------------------------------------------------------------------------
-- B5. The limit falls while the waiter is blocked
--
-- The limit is 2 when both writers begin. The holder takes its slot, holds
-- the quota row, and lowers the limit to 1 while the waiter is blocked on
-- that row. The waiter must be judged by the limit that is committed when
-- its lock is GRANTED.
--
-- This is the case that reproduced the over-admission before PR 1.1: the
-- waiter read the limit of its own statement, which began before the holder
-- committed.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000001';
UPDATE public.user_quotas SET max_posts_per_day = 2
 WHERE user_id = 'e1000000-0000-4000-8000-000000000001';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_lower_day(''b5-held'', ''e3000000-0000-4000-8000-000000000005'', ''e1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ', 1)');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_insert(''b5-waiter'', ''e3000000-0000-4000-8000-000000000006'', ''e1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $b5$ DECLARE v_count integer; v_used integer; v_holder text; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000001'
                 AND id IN ('e3000000-0000-4000-8000-000000000005', 'e3000000-0000-4000-8000-000000000006'));
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'b5-held');
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'b5-waiter');
  v_used := public.post_quota_usage('e1000000-0000-4000-8000-000000000001',
                                    (SELECT (reservation_at AT TIME ZONE 'UTC')::date
                                       FROM public.posts
                                      WHERE id = 'e3000000-0000-4000-8000-000000000005'), 'daily');

  ASSERT v_holder = 'committed',
    'B5a the holder commits under the limit that was in force when it wrote: ' || coalesce(v_holder, '<none>');
  ASSERT v_waiter LIKE 'refused: 23514 %POST_QUOTA_DAILY_EXCEEDED%',
    'B5b the waiter is refused by the limit that fell while it was blocked: ' || coalesce(v_waiter, '<none>');
  ASSERT v_count = 1,
    'B5c the day holds one committed post after the limit fell, and not ' || v_count;
  ASSERT v_used = 1,
    'B5d the bucket counts one reservation after both transactions committed, and not ' || v_used;
END; $b5$;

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
-- The cap of section 4.8 counts the day of one connected account through
-- public.post_tiktok_daily_usage(), which PR 1.1 made VOLATILE for the same
-- reason as the plan counter: a waiter that blocked for the quota lock counts
-- the day of the account as it stands when the lock is granted.
--
-- The PLAN scopes of the user are unlimited, so the cap of the ACCOUNT is the
-- only limit that can refuse.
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
  'SELECT public.post_quota_race_hold_tiktok(''d-held'', ''e3000000-0000-4000-8000-000000000030'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);

-- The second writer waits for the lock of the quota row.
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_tiktok(''d-waiter'', ''e3000000-0000-4000-8000-000000000031'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');

SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $d$ DECLARE v_used integer; v_count integer; v_holder text; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000003'
                 AND id IN ('e3000000-0000-4000-8000-000000000030', 'e3000000-0000-4000-8000-000000000031'));
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'd-held');
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'd-waiter');
  v_used := public.post_tiktok_daily_usage(
    'e1000000-0000-4000-8000-000000000003',
    'e2000000-0000-4000-8000-000000000001',
    (SELECT (reservation_at AT TIME ZONE 'UTC')::date
       FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000030'));

  ASSERT v_holder = 'committed',
    'D1 the holder of the last slot of the account commits: ' || coalesce(v_holder, '<none>');
  ASSERT v_waiter LIKE 'refused: 23514 %TIKTOK_DAILY_CAP_EXCEEDED%',
    'D2 the waiter of the last slot of the account is refused with the cap code: ' || coalesce(v_waiter, '<none>');
  ASSERT v_count = 1,
    'D3 exactly one post of the account is committed, and not ' || v_count;
  ASSERT v_used = 1,
    'D4 the account counts exactly one reservation after both transactions committed, and not ' || v_used;
END; $d$;

-- ---------------------------------------------------------------------------
-- D5. The cap falls while the waiter is blocked
--
-- The cap is 2 when both writers begin; the holder lowers it to 1 while the
-- waiter is blocked. The waiter must be judged by the cap that is committed
-- when its lock is granted.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000003';
UPDATE public.app_settings SET value = '{"enabled":true,"limit":2}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_tiktok_lower_cap(''d5-held'', ''e3000000-0000-4000-8000-000000000032'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ', 1)');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_tiktok(''d5-waiter'', ''e3000000-0000-4000-8000-000000000033'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_target'::timestamptz) || ')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $d5$ DECLARE v_used integer; v_count integer; v_holder text; v_waiter text; BEGIN
  v_count := (SELECT count(*) FROM public.posts
               WHERE user_id = 'e1000000-0000-4000-8000-000000000003'
                 AND id IN ('e3000000-0000-4000-8000-000000000032', 'e3000000-0000-4000-8000-000000000033'));
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'd5-held');
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'd5-waiter');
  v_used := public.post_tiktok_daily_usage(
    'e1000000-0000-4000-8000-000000000003',
    'e2000000-0000-4000-8000-000000000001',
    (SELECT (reservation_at AT TIME ZONE 'UTC')::date
       FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000032'));

  ASSERT v_holder = 'committed',
    'D5a the holder commits under the cap that was in force when it wrote: ' || coalesce(v_holder, '<none>');
  ASSERT v_waiter LIKE 'refused: 23514 %TIKTOK_DAILY_CAP_EXCEEDED%',
    'D5b the waiter is refused by the cap that fell while it was blocked: ' || coalesce(v_waiter, '<none>');
  ASSERT v_count = 1,
    'D5c exactly one post of the account is committed after the cap fell, and not ' || v_count;
  ASSERT v_used = 1,
    'D5d the account counts one reservation after both transactions committed, and not ' || v_used;
END; $d5$;

-- ---------------------------------------------------------------------------
-- THE SAME-DAY FIXTURE OF THE RETRY CASES.
--
-- A retry counts the day of its OWN statement (the local day of now() in the
-- profile zone), not a day the suite can name. The holder of an E case
-- therefore fills the day the retry itself will count: noon of the CURRENT
-- UTC day. A noon sits inside its day whenever the run starts, and the guard
-- below waits out the last half-minute of the day first, so the run cannot
-- straddle a midnight between the fixture and the retry's own day. A holder
-- that wrote into TOMORROW would leave today empty, a stale cap of one
-- would still accept the retry, and the case would prove nothing.
-- ---------------------------------------------------------------------------
DO $pqr_same_day_guard$
DECLARE
  v_remaining interval;
BEGIN
  -- now() is frozen at the transaction start of this DO block, so a WHILE
  -- that compares it twice never observes its own sleeps: entered in the
  -- last half-minute of the UTC day it can never exit and the statement
  -- times out. clock_timestamp() advances inside the block, so the remaining
  -- time to midnight is sampled ONCE and a single bounded sleep waits out
  -- the rest of the day plus a small margin past the midnight itself.
  v_remaining := (date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC')
                  + interval '1 day')
                 - (clock_timestamp() AT TIME ZONE 'UTC');
  IF v_remaining < interval '30 seconds' THEN
    PERFORM pg_sleep(EXTRACT(EPOCH FROM v_remaining) + 2.0);
  END IF;
END $pqr_same_day_guard$;

SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        + interval '12 hours')::text AS pqr_today_noon \gset

-- ---------------------------------------------------------------------------
-- E. The cap is switched OFF while a retry waits for the lock
--
-- The holder fills the retry's OWN day (today, one post on the account, the
-- cap of one) and then disables the cap while the retry is blocked on the
-- quota row. A retry that read the cap before the lock would refuse a
-- destination the cap no longer forbids: today's bucket is genuinely full,
-- so a stale cap of one refuses it. The case therefore fails the moment the
-- post-lock cap re-read is removed, which is exactly the bug it targets.
--
-- The retry adds a NEW destination: the failed post reserves no TikTok
-- account at all, so the account is not an original destination.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000003';
UPDATE public.app_settings SET value = '{"enabled":true,"limit":1}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('e3000000-0000-4000-8000-000000000034',
        'e1000000-0000-4000-8000-000000000003', ARRAY['facebook'], 'failed');

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_tiktok_disable_cap(''e-held'', ''e3000000-0000-4000-8000-000000000035'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_today_noon'::timestamptz) || ')');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_retry(''e-waiter'', ''e3000000-0000-4000-8000-000000000034'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $e$ DECLARE v_waiter jsonb; v_additions integer; v_cap jsonb; v_used integer;
              v_holder text; v_tz text; BEGIN
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'e-held');
  v_waiter := (SELECT outcome::jsonb FROM public.post_quota_race_outcomes WHERE label = 'e-waiter');
  v_additions := (SELECT count(*) FROM public.post_tiktok_retry_additions
                   WHERE post_id = 'e3000000-0000-4000-8000-000000000034');
  v_cap := public.post_tiktok_daily_cap_setting();
  v_tz := public.post_quota_timezone('e1000000-0000-4000-8000-000000000003');
  -- The bucket the retry judged, counted WITHOUT the retry's own addition
  -- (the counter excludes the retry's post): it is the count the waiter saw
  -- at the moment its lock was granted.
  v_used := public.post_tiktok_daily_usage(
    'e1000000-0000-4000-8000-000000000003',
    'e2000000-0000-4000-8000-000000000001',
    (SELECT (reservation_at AT TIME ZONE v_tz)::date
       FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000035'),
    'e3000000-0000-4000-8000-000000000034');

  ASSERT v_holder = 'committed',
    'E0 the holder of the account''s slot commits: ' || coalesce(v_holder, '<none>');
  ASSERT (SELECT (reservation_at AT TIME ZONE v_tz)::date
            FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000035')
         = (now() AT TIME ZONE v_tz)::date,
    'E0b the holder''s post sits in the CURRENT local day, the day the retry itself counts';
  ASSERT v_used = 1,
    'E0c the day the retry judged was genuinely full (one reservation), and not ' || v_used;
  ASSERT v_waiter ->> 'status' = 'accepted',
    'E1 the retry is accepted once the cap is off, and not ' || coalesce(v_waiter::text, '<none>');
  ASSERT v_additions = 1,
    'E2 the new destination is recorded once, and not ' || v_additions || ' times';
  ASSERT (v_cap ->> 'enabled') = 'false',
    'E3 the cap really is off when the retry is judged';
END; $e$;

-- ---------------------------------------------------------------------------
-- E5. The cap is switched ON over a full day while a retry waits for the lock
--
-- The mirror of E: the account's day is full when both sides begin, but the
-- cap is OFF. The holder takes the slot with the cap off, holds the quota
-- row, and raises the cap to enabled with a limit of one while the retry is
-- blocked on that row. The retry must be judged by the cap that is committed
-- when its lock is granted: the day it adds to is full, so the retry is
-- refused and NOTHING is recorded. A retry that read the cap before the lock
-- would judge the destination by a cap that was never in force at its lock,
-- and admit over a full day.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000003';
UPDATE public.app_settings SET value = '{"enabled":false,"limit":1}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('e3000000-0000-4000-8000-000000000036',
        'e1000000-0000-4000-8000-000000000003', ARRAY['facebook'], 'failed');

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

-- The preflight cleanup and case E must have left NO refusal log of this
-- fixture behind: case E is accepted and writes no refusal, and every run
-- before this one had its own logs removed. A count above zero here means
-- the cleanup missed, and the exactly-one assertion of E5g would then
-- prove nothing.
DO $pqr_e5_pre$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.system_logs l
                      WHERE l.source = 'post_admit_retry_targets'
                        AND l.metadata ->> 'post_id' = 'e3000000-0000-4000-8000-000000000036'
                        AND l.metadata ->> 'reason' = 'tiktok_daily_cap'),
    'E5pre the preflight left no refusal log of the E5 fixture behind';
END $pqr_e5_pre$;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_tiktok_enable_cap(''e5-held'', ''e3000000-0000-4000-8000-000000000037'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqr_today_noon'::timestamptz) || ')');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_retry(''e5-waiter'', ''e3000000-0000-4000-8000-000000000036'', ''e1000000-0000-4000-8000-000000000003'', ''e2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $e5$ DECLARE v_waiter jsonb; v_additions integer; v_cap jsonb; v_used integer;
               v_holder text; v_tz text; BEGIN
  v_holder := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'e5-held');
  v_waiter := (SELECT outcome::jsonb FROM public.post_quota_race_outcomes WHERE label = 'e5-waiter');
  v_additions := (SELECT count(*) FROM public.post_tiktok_retry_additions
                   WHERE post_id = 'e3000000-0000-4000-8000-000000000036');
  v_cap := public.post_tiktok_daily_cap_setting();
  v_tz := public.post_quota_timezone('e1000000-0000-4000-8000-000000000003');
  -- The committed state: the holder's post is the one reservation of the
  -- day, and the refused retry added nothing to it.
  v_used := public.post_tiktok_daily_usage(
    'e1000000-0000-4000-8000-000000000003',
    'e2000000-0000-4000-8000-000000000001',
    (SELECT (reservation_at AT TIME ZONE v_tz)::date
       FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000037'));

  ASSERT v_holder = 'committed',
    'E5a the holder of the account''s slot commits: ' || coalesce(v_holder, '<none>');
  ASSERT (SELECT (reservation_at AT TIME ZONE v_tz)::date
            FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000037')
         = (now() AT TIME ZONE v_tz)::date,
    'E5b the holder''s post sits in the CURRENT local day, the day the retry itself counts';
  ASSERT (v_cap ->> 'enabled') = 'true' AND (v_cap ->> 'limit') = '1',
    'E5c the cap really is raised to one while the retry is judged: ' || v_cap::text;
  ASSERT v_waiter ->> 'status' = 'refused' AND v_waiter ->> 'reason' = 'tiktok_daily_cap',
    'E5d the retry is refused by the cap that was raised while it was blocked: '
      || coalesce(v_waiter::text, '<none>');
  ASSERT v_additions = 0,
    'E5e the refused retry recorded NOTHING, and not ' || v_additions || ' additions';
  ASSERT v_used = 1,
    'E5f the committed day holds exactly the holder''s one reservation, and not ' || v_used;
  ASSERT (SELECT count(*) = 1 FROM public.system_logs l
                   WHERE l.source = 'post_admit_retry_targets'
                     AND l.metadata ->> 'post_id' = 'e3000000-0000-4000-8000-000000000036'
                     AND l.metadata ->> 'reason' = 'tiktok_daily_cap'),
    'E5g the refusal of the raised cap is written down EXACTLY ONCE, this run';
END; $e5$;

-- ---------------------------------------------------------------------------
-- F. The timezone changes while the waiter is blocked
--
-- The user is in UTC and holds one post a day. Two committed posts sit on
-- two different UTC days. The waiter moves the post of the earlier day to a
-- later instant of the SAME UTC day, which is the NEXT day in Asia/Kuwait.
--
-- The holder changes the profile zone to Asia/Kuwait while the waiter is
-- blocked on the quota row. The waiter must recompute its buckets with the
-- zone that is committed when its lock is granted: the move then lands on
-- the day that already holds the other post, and the day is full.
--
-- Before PR 1.1 the waiter computed its buckets with the zone of its own
-- statement: the move stayed inside one UTC day, the delta was zero, the
-- quota row was never locked and the post was admitted.
-- ---------------------------------------------------------------------------
DELETE FROM public.posts WHERE user_id = 'e1000000-0000-4000-8000-000000000004';
UPDATE public.profiles SET preferred_timezone = 'UTC'
 WHERE id = 'e1000000-0000-4000-8000-000000000004';

-- The target of this run is noon of the UTC day after the one it started
-- in. The post of the earlier day sits at 01:00 UTC of that day, and the post
-- of the later day at noon UTC of the day after it.
INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
VALUES ('e3000000-0000-4000-8000-000000000040', 'e1000000-0000-4000-8000-000000000004',
        ARRAY['facebook'], 'scheduled', now(),
        (:'pqr_target'::timestamptz - interval '11 hours')),
       ('e3000000-0000-4000-8000-000000000041', 'e1000000-0000-4000-8000-000000000004',
        ARRAY['facebook'], 'scheduled', now(),
        (:'pqr_target'::timestamptz + interval '24 hours'));

-- The schedule the refused move must leave behind, recorded before the race.
INSERT INTO public.post_quota_race_outcomes (label, outcome)
SELECT 'f-before', scheduled_at::text
  FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000040';

ALTER SEQUENCE public.post_quota_race_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_race_release RESTART WITH 1;

SELECT extensions.dblink_send_query('quota_race_a',
  'SELECT public.post_quota_race_hold_lock_tz(''f-held'', ''e1000000-0000-4000-8000-000000000004'', ''Asia/Kuwait'')');
SELECT public.post_quota_race_wait('public.post_quota_race_hold'::regclass);

-- The move: Day+1 22:30 UTC, the same UTC day, the next Kuwait day.
SELECT extensions.dblink_send_query('quota_race_b',
  'SELECT public.post_quota_race_try_move(''f-waiter'', ''e3000000-0000-4000-8000-000000000040'', ' || quote_literal(:'pqr_target'::timestamptz + interval '10 hours 30 minutes') || ')');
SELECT public.post_quota_race_wait_lock(:'quota_race_sess1_app', :'quota_race_sess2_app');
SELECT nextval('public.post_quota_race_release');

SELECT * FROM extensions.dblink_get_result('quota_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('quota_race_b') AS drained(outcome text);

DO $f$ DECLARE v_waiter text; v_tz text; v_moved text; v_before text; BEGIN
  v_waiter := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'f-waiter');
  v_tz := public.post_quota_timezone('e1000000-0000-4000-8000-000000000004');
  v_moved := (SELECT scheduled_at::text FROM public.posts WHERE id = 'e3000000-0000-4000-8000-000000000040');
  v_before := (SELECT outcome FROM public.post_quota_race_outcomes WHERE label = 'f-before');

  ASSERT v_tz = 'Asia/Kuwait',
    'F1 the zone really is Asia/Kuwait when the waiter is judged, and not ' || coalesce(v_tz, '<none>');
  ASSERT v_waiter LIKE 'refused: 23514 %POST_QUOTA_DAILY_EXCEEDED%',
    'F2 the move into the full Kuwait day is refused: ' || coalesce(v_waiter, '<none>');
  ASSERT v_moved = v_before,
    'F3 the refused move left the schedule of the post untouched: ' || coalesce(v_moved, '<none>');
END; $f$;

-- ---------------------------------------------------------------------------
-- The teardown
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_disconnect('quota_race_a');
SELECT extensions.dblink_disconnect('quota_race_b');

-- THE SHARED CLEANUP, the SAME function the preflight used, so the two can
-- never drift apart.
SELECT pg_temp.pqr_cleanup_fixtures();

-- The suite leaves NOTHING behind, its refusal logs included (GR2-002): a
-- log row left here would accumulate over repeated runs and would make the
-- exactly-one assertion of E5g lie on the next one.
DO $pqr_aftercheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.system_logs l
              WHERE l.source = 'post_admit_retry_targets'
                AND l.user_id IN (
                  'e1000000-0000-4000-8000-000000000001',
                  'e1000000-0000-4000-8000-000000000002',
                  'e1000000-0000-4000-8000-000000000003',
                  'e1000000-0000-4000-8000-000000000004')
                AND (l.metadata ->> 'post_id') IN (
                  'e3000000-0000-4000-8000-000000000034',
                  'e3000000-0000-4000-8000-000000000036')) THEN
    RAISE EXCEPTION 'FAIL: the cleanup left a fixture refusal log behind';
  END IF;
END $pqr_aftercheck$;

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
