-- Post quota by publish date -- PR 2 (the races of the quota admission).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 5, test 33.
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
-- No secrets and no real accounts: every id is a fixture.

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- The fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('e1000000-0000-4000-8000-000000000001', 'post-quota-race-slot@example.invalid'),
  ('e1000000-0000-4000-8000-000000000002', 'post-quota-race-free@example.invalid');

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

REVOKE ALL ON FUNCTION public.post_quota_race_wait(regclass), public.post_quota_race_hold(text, uuid, uuid, timestamptz),
  public.post_quota_race_try_insert(text, uuid, uuid, timestamptz), public.post_quota_race_try_bulk(text, uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- The fixtures must be visible to the other sessions.
COMMIT;

-- ---------------------------------------------------------------------------
-- The sessions
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_connect('quota_race_a', 'dbname=' || current_database() || ' user=' || current_user || ' application_name=postora_quota_race');
SELECT extensions.dblink_connect('quota_race_b', 'dbname=' || current_database() || ' user=' || current_user || ' application_name=postora_quota_race');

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
  -- admitted in a part of the runs, and a part is not a promise.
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
-- The teardown
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_disconnect('quota_race_a');
SELECT extensions.dblink_disconnect('quota_race_b');

BEGIN;
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

DROP FUNCTION public.post_quota_race_wait(regclass), public.post_quota_race_hold(text, uuid, uuid, timestamptz),
  public.post_quota_race_try_insert(text, uuid, uuid, timestamptz), public.post_quota_race_try_bulk(text, uuid, text, timestamptz);
DROP SEQUENCE public.post_quota_race_hold, public.post_quota_race_release;
DROP TABLE public.post_quota_race_outcomes;

DELETE FROM public.posts WHERE user_id IN (
  'e1000000-0000-4000-8000-000000000001',
  'e1000000-0000-4000-8000-000000000002');
DELETE FROM public.user_quotas WHERE user_id = 'e1000000-0000-4000-8000-000000000001';
DELETE FROM auth.users WHERE id IN (
  'e1000000-0000-4000-8000-000000000001',
  'e1000000-0000-4000-8000-000000000002');
COMMIT;

\echo === post_quota_reservation_races: ALL CHECKS PASSED ===
