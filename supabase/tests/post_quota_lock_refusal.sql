-- ============================================================================
-- post_quota_lock_refusal.sql
--
-- Proves that post quota admission refusals raise SQLSTATE PT409 (which
-- PostgREST 12.2.11 returns at once instead of retrying 40001) across the
-- real retry RPCs, the statement trigger, both rollout modes, the mode
-- change, a genuine REPEATABLE READ serialization failure (kept on 40001),
-- and fresh success after the holder ends (#760).
--
-- Fixtures are committed so dblink sessions can see them, and removed by
-- the shared cleanup function before and after the run. Refuses to run on
-- any database that is not a marked disposable harness.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== post_quota_lock_refusal: start ==='

DO $pqlr_guard$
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
END $pqlr_guard$;

DO $pqlr_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('post_quota_lock_refusal_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another post_quota_lock_refusal.sql invocation is already active on this database';
  END IF;
END $pqlr_suite_lock$;

CREATE OR REPLACE FUNCTION pg_temp.pqlr_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  DROP FUNCTION IF EXISTS public.post_quota_lr_wait(regclass);
  DROP FUNCTION IF EXISTS public.post_quota_lr_wait_lock(text, text);
  DROP FUNCTION IF EXISTS public.post_quota_lr_hold(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_hold_quota_only(text, uuid);
  DROP FUNCTION IF EXISTS public.post_quota_lr_hold_switch_mode(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_request_retry(text, uuid, uuid, uuid);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_request_retry_media(text, uuid, uuid, uuid[], uuid);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_action_claim(text, uuid, uuid, uuid, uuid);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_insert(text, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_multi_insert(text, uuid, uuid, uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_reschedule(text, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_try_retry_raw(text, uuid, uuid, uuid);
  DROP FUNCTION IF EXISTS public.post_quota_lr_rr_insert(uuid, uuid, timestamptz);
  DROP FUNCTION IF EXISTS public.post_quota_lr_rr_retry(uuid, uuid, uuid);

  DROP TABLE IF EXISTS public.post_quota_lr_outcomes;
  DROP SEQUENCE IF EXISTS public.post_quota_lr_hold;
  DROP SEQUENCE IF EXISTS public.post_quota_lr_release;

  DELETE FROM public.platform_posts
   WHERE post_id IN (
     SELECT id FROM public.posts WHERE user_id IN (
       'f1000000-0000-4000-8000-000000000001',
       'f1000000-0000-4000-8000-000000000002'));

  DELETE FROM public.post_tiktok_retry_additions
   WHERE post_id IN (
     SELECT id FROM public.posts WHERE user_id IN (
       'f1000000-0000-4000-8000-000000000001',
       'f1000000-0000-4000-8000-000000000002'));

  DELETE FROM public.posts WHERE user_id IN (
    'f1000000-0000-4000-8000-000000000001',
    'f1000000-0000-4000-8000-000000000002');

  DELETE FROM public.media_files WHERE id IN (
    'f4000000-0000-4000-8000-000000000001',
    'f4000000-0000-4000-8000-000000000002',
    'f4000000-0000-4000-8000-000000000003');

  DELETE FROM public.user_quotas WHERE user_id IN (
    'f1000000-0000-4000-8000-000000000001',
    'f1000000-0000-4000-8000-000000000002');

  DELETE FROM public.social_accounts WHERE id IN (
    'f2000000-0000-4000-8000-000000000001',
    'f2000000-0000-4000-8000-000000000002');

  DELETE FROM auth.users WHERE id IN (
    'f1000000-0000-4000-8000-000000000001',
    'f1000000-0000-4000-8000-000000000002');

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
END $fn$;

SELECT pg_temp.pqlr_cleanup_fixtures();

DO $pqlr_precheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.posts WHERE user_id IN (
              'f1000000-0000-4000-8000-000000000001',
              'f1000000-0000-4000-8000-000000000002'))
     OR EXISTS (SELECT 1 FROM auth.users WHERE id IN (
              'f1000000-0000-4000-8000-000000000001',
              'f1000000-0000-4000-8000-000000000002'))
     OR EXISTS (SELECT 1 FROM public.social_accounts WHERE id IN (
              'f2000000-0000-4000-8000-000000000001',
              'f2000000-0000-4000-8000-000000000002'))
     OR EXISTS (SELECT 1 FROM public.media_files WHERE id IN (
              'f4000000-0000-4000-8000-000000000001',
              'f4000000-0000-4000-8000-000000000002',
              'f4000000-0000-4000-8000-000000000003')) THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing post quota lock refusal fixture row';
  END IF;
END $pqlr_precheck$;

-- ---------------------------------------------------------------------------
-- Fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('f1000000-0000-4000-8000-000000000001', 'post-quota-lr-slot@example.invalid'),
  ('f1000000-0000-4000-8000-000000000002', 'post-quota-lr-free@example.invalid');

INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES
  ('f1000000-0000-4000-8000-000000000001', 1, -1, -1),
  ('f1000000-0000-4000-8000-000000000002', -1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('f2000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'tiktok', 'tt-lr-1', 'lr_one', 'fixture-token', true),
  ('f2000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000002', 'tiktok', 'tt-lr-2', 'lr_two', 'fixture-token', true);

INSERT INTO public.media_files (id, user_id, file_path, file_type)
VALUES
  ('f4000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'post-quota-lr/orig.jpg', 'image'),
  ('f4000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000001', 'post-quota-lr/rep1.jpg', 'image'),
  ('f4000000-0000-4000-8000-000000000003', 'f1000000-0000-4000-8000-000000000001', 'post-quota-lr/rep2.jpg', 'image');

CREATE TABLE public.post_quota_lr_outcomes (
  label text PRIMARY KEY,
  outcome text NOT NULL
);

CREATE SEQUENCE public.post_quota_lr_hold;
CREATE SEQUENCE public.post_quota_lr_release;

CREATE FUNCTION public.post_quota_lr_wait(p_seq regclass)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
  v_called boolean := false;
BEGIN
  FOR i IN 1..1200 LOOP
    EXECUTE format('SELECT is_called FROM public.%I', p_seq::text) INTO v_called;
    IF v_called THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'the lock refusal signal % never came', p_seq::text;
END;
$$;

CREATE FUNCTION public.post_quota_lr_wait_lock(p_holder_app text, p_contender_app text)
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
  RAISE EXCEPTION 'FAIL: contender session % never waited on lock held by %', p_contender_app, p_holder_app;
END;
$$;

CREATE FUNCTION public.post_quota_lr_hold(p_label text, p_id uuid, p_user uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
  VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);

  PERFORM nextval('public.post_quota_lr_hold');
  PERFORM public.post_quota_lr_wait('public.post_quota_lr_release'::regclass);

  INSERT INTO public.post_quota_lr_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

CREATE FUNCTION public.post_quota_lr_hold_quota_only(p_label text, p_user uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM public.user_quotas WHERE user_id = p_user FOR UPDATE;

  PERFORM nextval('public.post_quota_lr_hold');
  PERFORM public.post_quota_lr_wait('public.post_quota_lr_release'::regclass);

  INSERT INTO public.post_quota_lr_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

CREATE FUNCTION public.post_quota_lr_hold_switch_mode(p_label text, p_id uuid, p_user uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
  VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);

  PERFORM nextval('public.post_quota_lr_hold');
  PERFORM public.post_quota_lr_wait('public.post_quota_lr_release'::regclass);

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.post_quota_lr_outcomes (label, outcome)
  VALUES (p_label, 'committed');
  RETURN 'committed';
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_request_retry(p_label text, p_post uuid, p_user uuid, p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_result text;
BEGIN
  BEGIN
    v_result := public.request_post_retry(p_post, p_user, ARRAY[p_account])::text;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_result := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_result);
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_request_retry_media(p_label text, p_post uuid, p_user uuid, p_media_ids uuid[], p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_result text;
BEGIN
  BEGIN
    v_result := public.request_post_retry_with_media(p_post, p_user, p_media_ids, ARRAY[p_account])::text;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_result := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_result);
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_action_claim(p_label text, p_post uuid, p_user uuid, p_claim uuid, p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_result text;
BEGIN
  BEGIN
    v_result := public.claim_post_action_processing(p_post, p_user, p_claim, ARRAY[p_account])::text;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_result := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_result);
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_insert(p_label text, p_id uuid, p_user uuid, p_at timestamptz)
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
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_multi_insert(p_label text, p_id1 uuid, p_u1 uuid, p_id2 uuid, p_u2 uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_outcome text;
BEGIN
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
    VALUES
      (p_id1, p_u1, ARRAY['facebook'], 'pending', p_at, p_at),
      (p_id2, p_u2, ARRAY['facebook'], 'pending', p_at, p_at);
    v_outcome := 'committed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_outcome := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_reschedule(p_label text, p_post uuid, p_at timestamptz)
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
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.post_quota_lr_try_retry_raw(p_label text, p_post uuid, p_user uuid, p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
  v_result text;
BEGIN
  BEGIN
    v_result := public.post_admit_retry_targets(p_post, p_user, ARRAY[p_account])::text;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    v_result := 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
  INSERT INTO public.post_quota_lr_outcomes (label, outcome) VALUES (p_label, v_result);
  RETURN v_result;
END;
$$;

-- Called inside an open REPEATABLE READ transaction whose snapshot precedes
-- a committed update to the user's quota row. Returns the SQLSTATE and message
-- without writing to the outcomes table (the caller logs it after ROLLBACK).
CREATE FUNCTION public.post_quota_lr_rr_insert(p_id uuid, p_user uuid, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
BEGIN
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
    VALUES (p_id, p_user, ARRAY['facebook'], 'pending', p_at, p_at);
    RETURN 'committed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    RETURN 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
END;
$$;

CREATE FUNCTION public.post_quota_lr_rr_retry(p_post uuid, p_user uuid, p_account uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_message text;
BEGIN
  BEGIN
    RETURN public.post_admit_retry_targets(p_post, p_user, ARRAY[p_account])::text;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT;
    RETURN 'refused: ' || SQLSTATE || ' ' || v_message;
  END;
END;
$$;

REVOKE ALL ON FUNCTION
  public.post_quota_lr_wait(regclass),
  public.post_quota_lr_wait_lock(text, text),
  public.post_quota_lr_hold(text, uuid, uuid, timestamptz),
  public.post_quota_lr_hold_quota_only(text, uuid),
  public.post_quota_lr_hold_switch_mode(text, uuid, uuid, timestamptz),
  public.post_quota_lr_try_request_retry(text, uuid, uuid, uuid),
  public.post_quota_lr_try_request_retry_media(text, uuid, uuid, uuid[], uuid),
  public.post_quota_lr_try_action_claim(text, uuid, uuid, uuid, uuid),
  public.post_quota_lr_try_insert(text, uuid, uuid, timestamptz),
  public.post_quota_lr_try_multi_insert(text, uuid, uuid, uuid, uuid, timestamptz),
  public.post_quota_lr_try_reschedule(text, uuid, timestamptz),
  public.post_quota_lr_try_retry_raw(text, uuid, uuid, uuid),
  public.post_quota_lr_rr_insert(uuid, uuid, timestamptz),
  public.post_quota_lr_rr_retry(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

-- ---------------------------------------------------------------------------
-- Sessions
-- ---------------------------------------------------------------------------
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_l1'
         ELSE 'postora_quota_lr_s1'
       END AS pqlr_sess1_app \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_l2'
         ELSE 'postora_quota_lr_s2'
       END AS pqlr_sess2_app \gset

SELECT (date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '36 hours')::text
       AS pqlr_target \gset

SELECT extensions.dblink_connect(
  'lock_refusal_a',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'pqlr_sess1_app'
);
SELECT extensions.dblink_connect(
  'lock_refusal_b',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'pqlr_sess2_app'
);

-- ---------------------------------------------------------------------------
-- A. The three retry RPCs under a held quota row, in reservation mode
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

-- Failed post with original media and a failed platform_posts row. Its
-- platform is facebook so acct_slot (tiktok) is a new destination candidate
-- that forces the quota-row lock.
INSERT INTO public.posts (id, user_id, platforms, status, media_file_ids)
VALUES ('f3000000-0000-4000-8000-00000000000a',
        'f1000000-0000-4000-8000-000000000001',
        ARRAY['facebook'],
        'failed',
        ARRAY['f4000000-0000-4000-8000-000000000001'::uuid]);

INSERT INTO public.platform_posts (id, post_id, social_account_id, platform, status, error_message)
VALUES ('f6000000-0000-4000-8000-00000000000a',
        'f3000000-0000-4000-8000-00000000000a',
        NULL,
        'facebook',
        'failed',
        'fixture failure');

-- Scheduled post used by Case B reschedule (on an earlier day so it does not
-- collide with the holder on pqlr_target).
INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
VALUES ('f3000000-0000-4000-8000-00000000000b',
        'f1000000-0000-4000-8000-000000000001',
        ARRAY['facebook'],
        'scheduled',
        :'pqlr_target'::timestamptz - interval '2 days',
        :'pqlr_target'::timestamptz - interval '2 days');

INSERT INTO public.post_quota_lr_outcomes (label, outcome)
SELECT 'b-sched-before', scheduled_at::text
  FROM public.posts WHERE id = 'f3000000-0000-4000-8000-00000000000b';

ALTER SEQUENCE public.post_quota_lr_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_lr_release RESTART WITH 1;

SELECT extensions.dblink_send_query('lock_refusal_a',
  'SELECT public.post_quota_lr_hold(''a-held'', ''f3000000-0000-4000-8000-000000000001'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait('public.post_quota_lr_hold'::regclass);

SELECT extensions.dblink_exec('lock_refusal_b', 'SET lock_timeout = ''150ms''');
SELECT extensions.dblink_exec('lock_refusal_b', 'SET statement_timeout = ''800ms''');

-- A1: request_post_retry
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_request_retry(''a-retry'', ''f3000000-0000-4000-8000-00000000000a'', ''f1000000-0000-4000-8000-000000000001'', ''f2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');

DO $a_wait1$
DECLARE i integer; v_outcome text;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT outcome INTO v_outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-retry';
    EXIT WHEN v_outcome IS NOT NULL;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_outcome IS NOT NULL, 'FAIL: request_post_retry refusal never landed within five seconds';
END $a_wait1$;
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- A2: request_post_retry_with_media
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_request_retry_media(''a-retry-media'', ''f3000000-0000-4000-8000-00000000000a'', ''f1000000-0000-4000-8000-000000000001'', ARRAY[''f4000000-0000-4000-8000-000000000002''::uuid, ''f4000000-0000-4000-8000-000000000003''::uuid], ''f2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');

DO $a_wait2$
DECLARE i integer; v_outcome text;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT outcome INTO v_outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-retry-media';
    EXIT WHEN v_outcome IS NOT NULL;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_outcome IS NOT NULL, 'FAIL: request_post_retry_with_media refusal never landed within five seconds';
END $a_wait2$;
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- A3: claim_post_action_processing with a live lease
UPDATE public.posts
   SET action_claim_id = 'f5000000-0000-4000-8000-000000000001'::uuid,
       action_claimed_at = now()
 WHERE id = 'f3000000-0000-4000-8000-00000000000a';

SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_action_claim(''a-claim'', ''f3000000-0000-4000-8000-00000000000a'', ''f1000000-0000-4000-8000-000000000001'', ''f5000000-0000-4000-8000-000000000001'', ''f2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');

DO $a_wait3$
DECLARE i integer; v_outcome text;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT outcome INTO v_outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-claim';
    EXIT WHEN v_outcome IS NOT NULL;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_outcome IS NOT NULL, 'FAIL: claim_post_action_processing refusal never landed within five seconds';
END $a_wait3$;
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- ---------------------------------------------------------------------------
-- B. Statement trigger under the same held quota row
-- ---------------------------------------------------------------------------
-- B1: multi-owner growing insert (unblocked owner first, blocked owner second)
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_multi_insert(''b-multi'', ''f3000000-0000-4000-8000-000000000002'', ''f1000000-0000-4000-8000-000000000002'', ''f3000000-0000-4000-8000-000000000003'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');

DO $b_wait1$
DECLARE i integer; v_outcome text;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT outcome INTO v_outcome FROM public.post_quota_lr_outcomes WHERE label = 'b-multi';
    EXIT WHEN v_outcome IS NOT NULL;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_outcome IS NOT NULL, 'FAIL: multi-owner insert refusal never landed within five seconds';
END $b_wait1$;
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- B2: reschedule onto the held day
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_reschedule(''b-resched'', ''f3000000-0000-4000-8000-00000000000b'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');

DO $b_wait2$
DECLARE i integer; v_outcome text;
BEGIN
  FOR i IN 1..100 LOOP
    SELECT outcome INTO v_outcome FROM public.post_quota_lr_outcomes WHERE label = 'b-resched';
    EXIT WHEN v_outcome IS NOT NULL;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_outcome IS NOT NULL, 'FAIL: reschedule refusal never landed within five seconds';
END $b_wait2$;
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- Read caller settings on session B before releasing the holder.
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT current_setting(''lock_timeout''), current_setting(''statement_timeout'')');
INSERT INTO public.post_quota_lr_outcomes (label, outcome)
SELECT 'a-timeout', lock_setting || ' / ' || statement_setting
  FROM extensions.dblink_get_result('lock_refusal_b')
       AS t(lock_setting text, statement_setting text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

SELECT nextval('public.post_quota_lr_release');
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS drained(outcome text);

DO $ab_check$
DECLARE
  v_holder text;
  v_r1 text;
  v_r2 text;
  v_r3 text;
  v_b1 text;
  v_b2 text;
  v_timeout text;
  v_sched_before text;
BEGIN
  v_holder := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-held');
  v_r1 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-retry');
  v_r2 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-retry-media');
  v_r3 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-claim');
  v_b1 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'b-multi');
  v_b2 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'b-resched');
  v_timeout := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'a-timeout');
  v_sched_before := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'b-sched-before');

  ASSERT v_holder = 'committed', 'AB0 holder committed: ' || coalesce(v_holder, '<none>');

  ASSERT v_r1 LIKE 'refused: PT409 %POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_r1 NOT LIKE '%55P03%' AND v_r1 NOT LIKE '%57014%',
    'A1 request_post_retry answers PT409 POST_QUOTA_LOCK_UNAVAILABLE: ' || coalesce(v_r1, '<none>');
  ASSERT v_r2 LIKE 'refused: PT409 %POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_r2 NOT LIKE '%55P03%' AND v_r2 NOT LIKE '%57014%',
    'A2 request_post_retry_with_media answers PT409 POST_QUOTA_LOCK_UNAVAILABLE: ' || coalesce(v_r2, '<none>');
  ASSERT v_r3 LIKE 'refused: PT409 %POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_r3 NOT LIKE '%55P03%' AND v_r3 NOT LIKE '%57014%',
    'A3 claim_post_action_processing answers PT409 POST_QUOTA_LOCK_UNAVAILABLE: ' || coalesce(v_r3, '<none>');
  ASSERT v_timeout = '150ms / 800ms',
    'A4 caller timeouts are preserved: ' || coalesce(v_timeout, '<none>');

  ASSERT (SELECT status = 'failed'
             AND processing_started_at IS NULL
             AND publish_requested_at IS NULL
             AND retry_request_at IS NULL
             AND media_file_ids = ARRAY['f4000000-0000-4000-8000-000000000001'::uuid]
            FROM public.posts WHERE id = 'f3000000-0000-4000-8000-00000000000a'),
    'A5 failed post kept status, no stamps, no processing claim, and original media';
  ASSERT EXISTS (SELECT 1 FROM public.platform_posts
                  WHERE id = 'f6000000-0000-4000-8000-00000000000a'
                    AND post_id = 'f3000000-0000-4000-8000-00000000000a'
                    AND status = 'failed'),
    'A6 failed platform_posts row is still present';
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts
                      WHERE post_id = 'f3000000-0000-4000-8000-00000000000a'
                        AND status = 'pending'),
    'A7 no pending platform_posts row was created';
  ASSERT (SELECT count(*) = 0 FROM public.post_tiktok_retry_additions
           WHERE post_id = 'f3000000-0000-4000-8000-00000000000a'),
    'A8 no retry addition was written';

  ASSERT v_b1 LIKE 'refused: PT409 %POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_b1 NOT LIKE '%55P03%' AND v_b1 NOT LIKE '%57014%',
    'B1 multi-owner growing insert answers PT409 POST_QUOTA_LOCK_UNAVAILABLE: ' || coalesce(v_b1, '<none>');
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts
                      WHERE id IN ('f3000000-0000-4000-8000-000000000002',
                                   'f3000000-0000-4000-8000-000000000003')),
    'B2 refused multi-owner insert rolled back both owners';

  ASSERT v_b2 LIKE 'refused: PT409 %POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_b2 NOT LIKE '%55P03%' AND v_b2 NOT LIKE '%57014%',
    'B3 reschedule answers PT409 POST_QUOTA_LOCK_UNAVAILABLE: ' || coalesce(v_b2, '<none>');
  ASSERT (SELECT scheduled_at::text = v_sched_before
            FROM public.posts WHERE id = 'f3000000-0000-4000-8000-00000000000b'),
    'B4 refused reschedule left scheduled_at untouched';
END; $ab_check$;

-- Clear the action lease placed for A3 so Case C can call request_post_retry.
UPDATE public.posts SET action_claim_id = NULL, action_claimed_at = NULL
 WHERE id = 'f3000000-0000-4000-8000-00000000000a';

-- ---------------------------------------------------------------------------
-- C. In creation_date mode, holding the quota row does not block retry or reschedule
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

ALTER SEQUENCE public.post_quota_lr_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_lr_release RESTART WITH 1;

SELECT extensions.dblink_send_query('lock_refusal_a',
  'SELECT public.post_quota_lr_hold_quota_only(''c-held'', ''f1000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_lr_wait('public.post_quota_lr_hold'::regclass);

SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_request_retry(''c-retry'', ''f3000000-0000-4000-8000-00000000000a'', ''f1000000-0000-4000-8000-000000000001'', ''f2000000-0000-4000-8000-000000000001'')');
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_reschedule(''c-resched'', ''f3000000-0000-4000-8000-00000000000b'', ' || quote_literal(:'pqlr_target'::timestamptz + interval '3 days') || ')');
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

SELECT nextval('public.post_quota_lr_release');
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS drained(outcome text);

DO $c_check$
DECLARE v_retry jsonb; v_resched text;
BEGIN
  v_retry := (SELECT outcome::jsonb FROM public.post_quota_lr_outcomes WHERE label = 'c-retry');
  v_resched := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'c-resched');
  ASSERT v_retry ->> 'status' = 'accepted',
    'C1 creation_date retry succeeds while quota row is held: ' || coalesce(v_retry::text, '<none>');
  ASSERT v_resched = 'committed',
    'C2 creation_date reschedule succeeds while quota row is held: ' || coalesce(v_resched, '<none>');
END; $c_check$;

SELECT extensions.dblink_exec('lock_refusal_b', 'RESET statement_timeout');
SELECT extensions.dblink_exec('lock_refusal_b', 'RESET lock_timeout');

-- ---------------------------------------------------------------------------
-- D. Mode switch reservation -> creation_date while waiting
-- ---------------------------------------------------------------------------
-- D1: growing insert refuses with PT409 POST_QUOTA_MODE_CHANGED and writes nothing.
DELETE FROM public.posts WHERE user_id = 'f1000000-0000-4000-8000-000000000001';
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';

ALTER SEQUENCE public.post_quota_lr_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_lr_release RESTART WITH 1;

SELECT extensions.dblink_send_query('lock_refusal_a',
  'SELECT public.post_quota_lr_hold_switch_mode(''d1-held'', ''f3000000-0000-4000-8000-000000000004'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait('public.post_quota_lr_hold'::regclass);
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_insert(''d1-waiter'', ''f3000000-0000-4000-8000-000000000005'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');
SELECT nextval('public.post_quota_lr_release');

SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

DO $d1_no_row$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE id = 'f3000000-0000-4000-8000-000000000005'),
    'D2 refused mode-switch insert left no row';
END; $d1_no_row$;

-- Remove holder's future-dated row so the fresh legacy insert can run cleanly.
DELETE FROM public.posts WHERE id = 'f3000000-0000-4000-8000-000000000004';
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_insert(''d1-fresh'', ''f3000000-0000-4000-8000-000000000006'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

-- D2: post_admit_retry_targets records eligible additions and raises nothing
-- when mode switches reservation -> creation_date while it waits.
DELETE FROM public.posts WHERE user_id = 'f1000000-0000-4000-8000-000000000001';
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('f3000000-0000-4000-8000-00000000000c',
        'f1000000-0000-4000-8000-000000000001', ARRAY['facebook'], 'failed');

ALTER SEQUENCE public.post_quota_lr_hold RESTART WITH 1;
ALTER SEQUENCE public.post_quota_lr_release RESTART WITH 1;

SELECT extensions.dblink_send_query('lock_refusal_a',
  'SELECT public.post_quota_lr_hold_switch_mode(''d2-held'', ''f3000000-0000-4000-8000-000000000007'', ''f1000000-0000-4000-8000-000000000001'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')');
SELECT public.post_quota_lr_wait('public.post_quota_lr_hold'::regclass);
SELECT extensions.dblink_send_query('lock_refusal_b',
  'SELECT public.post_quota_lr_try_retry_raw(''d2-retry'', ''f3000000-0000-4000-8000-00000000000c'', ''f1000000-0000-4000-8000-000000000001'', ''f2000000-0000-4000-8000-000000000001'')');
SELECT public.post_quota_lr_wait_lock(:'pqlr_sess1_app', :'pqlr_sess2_app');
SELECT nextval('public.post_quota_lr_release');

SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('lock_refusal_b') AS drained(outcome text);

DO $d_check$
DECLARE v_d1 text; v_d1_fresh text; v_d2 jsonb;
BEGIN
  v_d1 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'd1-waiter');
  v_d1_fresh := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'd1-fresh');
  v_d2 := (SELECT outcome::jsonb FROM public.post_quota_lr_outcomes WHERE label = 'd2-retry');

  ASSERT v_d1 LIKE 'refused: PT409 %POST_QUOTA_MODE_CHANGED%',
    'D1 growing insert after mode switch answers PT409 POST_QUOTA_MODE_CHANGED: ' || coalesce(v_d1, '<none>');
  ASSERT v_d1_fresh = 'committed',
    'D3 fresh insert passes legacy check: ' || coalesce(v_d1_fresh, '<none>');
  ASSERT v_d2 ->> 'status' = 'accepted',
    'D4 retry helper after mode switch raises nothing and accepts: ' || coalesce(v_d2::text, '<none>');
  ASSERT (SELECT count(*) = 1 FROM public.post_tiktok_retry_additions
           WHERE post_id = 'f3000000-0000-4000-8000-00000000000c'),
    'D5 retry helper recorded its eligible addition';
END; $d_check$;

-- ---------------------------------------------------------------------------
-- E. Genuine REPEATABLE READ serialization failure stays on 40001
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';
UPDATE public.app_settings SET value = '{"enabled":true,"limit":10}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('f3000000-0000-4000-8000-00000000000e',
        'f1000000-0000-4000-8000-000000000002', ARRAY['facebook'], 'failed');

-- E1: growing insert hits user_quotas UPDATE in a stale REPEATABLE READ snapshot.
SELECT extensions.dblink_exec('lock_refusal_b', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT * FROM extensions.dblink('lock_refusal_b', 'SELECT 1') AS t(x integer);
UPDATE public.user_quotas SET updated_at = now()
 WHERE user_id = 'f1000000-0000-4000-8000-000000000002';
INSERT INTO public.post_quota_lr_outcomes (label, outcome)
SELECT 'e1-rr-insert', outcome
  FROM extensions.dblink('lock_refusal_b',
    'SELECT public.post_quota_lr_rr_insert(''f3000000-0000-4000-8000-000000000008'', ''f1000000-0000-4000-8000-000000000002'', ' || quote_literal(:'pqlr_target'::timestamptz) || ')')
    AS t(outcome text);
SELECT extensions.dblink_exec('lock_refusal_b', 'ROLLBACK');

-- E2: post_admit_retry_targets hits user_quotas UPDATE in a stale REPEATABLE READ snapshot.
SELECT extensions.dblink_exec('lock_refusal_b', 'BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT * FROM extensions.dblink('lock_refusal_b', 'SELECT 1') AS t(x integer);
UPDATE public.user_quotas SET updated_at = now()
 WHERE user_id = 'f1000000-0000-4000-8000-000000000002';
INSERT INTO public.post_quota_lr_outcomes (label, outcome)
SELECT 'e2-rr-retry', outcome
  FROM extensions.dblink('lock_refusal_b',
    'SELECT public.post_quota_lr_rr_retry(''f3000000-0000-4000-8000-00000000000e'', ''f1000000-0000-4000-8000-000000000002'', ''f2000000-0000-4000-8000-000000000002'')')
    AS t(outcome text);
SELECT extensions.dblink_exec('lock_refusal_b', 'ROLLBACK');

DO $e_check$
DECLARE v_e1 text; v_e2 text;
BEGIN
  v_e1 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'e1-rr-insert');
  v_e2 := (SELECT outcome FROM public.post_quota_lr_outcomes WHERE label = 'e2-rr-retry');

  ASSERT v_e1 LIKE 'refused: 40001 %'
     AND v_e1 NOT LIKE '%POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_e1 NOT LIKE '%POST_QUOTA_MODE_CHANGED%',
    'E1 genuine serialization failure on insert keeps 40001 without domain tokens: ' || coalesce(v_e1, '<none>');
  ASSERT v_e2 LIKE 'refused: 40001 %'
     AND v_e2 NOT LIKE '%POST_QUOTA_LOCK_UNAVAILABLE%'
     AND v_e2 NOT LIKE '%POST_QUOTA_MODE_CHANGED%',
    'E2 genuine serialization failure on retry keeps 40001 without domain tokens: ' || coalesce(v_e2, '<none>');
END; $e_check$;

-- ---------------------------------------------------------------------------
-- F. After the holder ends, a fresh retry succeeds once
-- ---------------------------------------------------------------------------
UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
 WHERE key = 'tiktok_daily_post_cap';

DELETE FROM public.posts WHERE user_id = 'f1000000-0000-4000-8000-000000000001';
INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('f3000000-0000-4000-8000-00000000000f',
        'f1000000-0000-4000-8000-000000000001', ARRAY['facebook'], 'failed');

DO $f_check$
DECLARE v_result jsonb;
BEGIN
  v_result := public.request_post_retry(
    'f3000000-0000-4000-8000-00000000000f',
    'f1000000-0000-4000-8000-000000000001',
    ARRAY['f2000000-0000-4000-8000-000000000001'::uuid]);
  ASSERT v_result ->> 'status' = 'accepted',
    'F1 fresh retry after holder release succeeds: ' || coalesce(v_result::text, '<none>');
  ASSERT (SELECT status = 'pending'
             AND retry_request_at IS NOT NULL
             AND publish_requested_at IS NOT NULL
            FROM public.posts WHERE id = 'f3000000-0000-4000-8000-00000000000f'),
    'F2 post transitioned to pending with retry and publish stamps';
  ASSERT (SELECT count(*) = 1 FROM public.post_tiktok_retry_additions
           WHERE post_id = 'f3000000-0000-4000-8000-00000000000f'),
    'F3 exactly one retry addition was recorded';
END; $f_check$;

-- ---------------------------------------------------------------------------
-- Teardown
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_disconnect('lock_refusal_a');
SELECT extensions.dblink_disconnect('lock_refusal_b');

SELECT pg_temp.pqlr_cleanup_fixtures();

DO $pqlr_suite_unlock$
DECLARE v_released boolean;
BEGIN
  v_released := pg_advisory_unlock(hashtext('post_quota_lock_refusal_suite'), 1);
  IF NOT v_released THEN
    RAISE EXCEPTION 'FAIL: the suite advisory lock was not held';
  END IF;
END $pqlr_suite_unlock$;

\echo '=== post_quota_lock_refusal: ALL CHECKS PASSED ==='
