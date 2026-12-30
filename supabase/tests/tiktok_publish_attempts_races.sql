-- ============================================================================
-- tiktok_publish_attempts_races.sql
--
-- The two-session races of the TikTok durable publish attempt (migrations
-- 20261216120000 and 20261216130000).
-- Plan: docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
--
-- Every case is TWO INDEPENDENT POSTGRES SESSIONS (dblink backends) with a
-- DETERMINISTIC barrier: the contender is released only once pg_stat_activity
-- proves it is really blocked on the holder's transaction, and every assertion
-- is a POST-COMMIT read. A single-session suite cannot prove any of this, and
-- a fixed sleep would measure the absence of contention instead of the
-- contention.
--
-- The cases:
--   A  concurrent registration - two workers, one destination: the second is
--      refused with attempt_open and exactly one row exists;
--   B  lost acknowledgement - the same publish id from two sessions: the
--      second replays onto the same row;
--   C  concurrent review orphan settle and attempt registration - one row;
--   D  stale lease - a pass whose lease was replaced writes nothing;
--   E  delayed status versus webhook - two contradicting settlements: one
--      wins, the other reads the STORED winner, one notification;
--   F  superseded worker, in BOTH public guard modes - the fence is the SQL,
--      not the rollout switch.
--
-- WHY IT IS A SEPARATE FILE: it COMMITS its fixtures (a session of another
-- connection cannot see uncommitted rows), so it cannot roll back. It owns its
-- fixtures, removes exactly those before the run and after it, and refuses to
-- run against a database that is not a disposable harness.
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production.
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== tiktok_publish_attempts_races: start ==='

-- ---------------------------------------------------------------------------
-- The disposable-database guard.
-- ---------------------------------------------------------------------------
DO $tpr_guard$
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
END $tpr_guard$;

-- One invocation of this file at a time on this database. Session-level, so it
-- survives the commits this file makes.
DO $tpr_suite_lock$
BEGIN
  IF NOT pg_try_advisory_lock(hashtext('tiktok_publish_attempts_races_suite'), 1) THEN
    RAISE EXCEPTION 'FAIL: another tiktok_publish_attempts_races.sql invocation is already active on this database';
  END IF;
END $tpr_suite_lock$;

-- ---------------------------------------------------------------------------
-- THE SHARED CLEANUP: one function for the preflight AND the final cleanup.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pg_temp.tpr_cleanup_fixtures() RETURNS void
LANGUAGE plpgsql AS $fn$
BEGIN
  DROP FUNCTION IF EXISTS public.tiktok_race_baseline(regclass);
  DROP FUNCTION IF EXISTS public.tiktok_race_wait(regclass, bigint);
  DROP FUNCTION IF EXISTS public.tiktok_race_wait_lock(text, text);
  DROP FUNCTION IF EXISTS public.tiktok_race_content(uuid);
  DROP FUNCTION IF EXISTS public.tiktok_race_record_hold(text, uuid, uuid, timestamptz, text, jsonb, uuid[]);
  DROP FUNCTION IF EXISTS public.tiktok_race_record_try(text, uuid, uuid, timestamptz, text, jsonb, uuid[]);
  DROP FUNCTION IF EXISTS public.tiktok_race_review_record_try(text, uuid, uuid, uuid, timestamptz, text, jsonb);
  DROP FUNCTION IF EXISTS public.tiktok_race_review_record_hold(text, uuid, uuid, uuid, timestamptz, text, jsonb);
  DROP FUNCTION IF EXISTS public.tiktok_race_orphan_hold(text, uuid, uuid, uuid, text);
  DROP FUNCTION IF EXISTS public.tiktok_race_orphan_try(text, uuid, uuid, uuid, text);
  DROP FUNCTION IF EXISTS public.tiktok_race_settle_hold(text, uuid, text, uuid, text, text, text, text);
  DROP FUNCTION IF EXISTS public.tiktok_race_settle_try(text, uuid, text, uuid, text, text, text, text);
  DROP FUNCTION IF EXISTS public.tiktok_race_replace_attempt_hold(text, uuid);
  DROP FUNCTION IF EXISTS public.tiktok_race_close_fanout_hold(text, uuid, timestamptz, jsonb, uuid[]);
  DROP FUNCTION IF EXISTS public.tiktok_race_observe_mode(text);
  DROP FUNCTION IF EXISTS public.tiktok_race_reschedule_after_release(text, uuid, uuid, timestamptz, text);

  DROP TABLE IF EXISTS public.tiktok_race_outcomes;
  DROP SEQUENCE IF EXISTS public.tiktok_race_hold;
  DROP SEQUENCE IF EXISTS public.tiktok_race_release;

  -- The review submissions go FIRST: a submission that is still dispatching
  -- or publishing locks its post and its result rows against a direct delete
  -- (tiktok_review_guard_platform_post), so the cleanup has to retire them
  -- before it removes anything they guard.
  DELETE FROM public.tiktok_review_submissions WHERE id IN (
    '8f000001-0000-4000-8000-000000000001',
    '8f000002-0000-4000-8000-000000000002');
  DELETE FROM public.tiktok_review_drafts WHERE id IN (
    '8e000001-0000-4000-8000-000000000001',
    '8e000002-0000-4000-8000-000000000002');

  DELETE FROM public.platform_posts WHERE post_id IN (
    '8c000001-0000-4000-8000-000000000001',
    '8c000002-0000-4000-8000-000000000002',
    '8c000003-0000-4000-8000-000000000003',
    '8c000004-0000-4000-8000-000000000004',
    '8c000005-0000-4000-8000-000000000005',
    '8c000006-0000-4000-8000-000000000006',
    '8c000007-0000-4000-8000-000000000007',
    '8c000008-0000-4000-8000-000000000008');

  DELETE FROM public.tiktok_webhook_events WHERE publish_id LIKE 'publish-race-%';

  DELETE FROM public.posts WHERE user_id IN (
    '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
    '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b');

  DELETE FROM public.user_quotas WHERE user_id IN (
    '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
    '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b');

  DELETE FROM public.social_accounts WHERE id IN (
    '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
    '8a8a8a8a-bbbb-4111-8111-8a8a8a8a8a8a',
    '8b8b8b8b-aaaa-4111-8111-8b8b8b8b8b8b');

  DELETE FROM auth.users WHERE id IN (
    '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
    '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b');

  -- The rollout switch the guard cases drive goes back to what it was.
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END $fn$;

-- The leftover cleanup, before the run: a failed run never blocks a rerun.
SELECT pg_temp.tpr_cleanup_fixtures();

DO $tpr_precheck$
BEGIN
  IF EXISTS (SELECT 1 FROM public.posts WHERE user_id IN (
              '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
              '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b'))
     OR EXISTS (SELECT 1 FROM auth.users WHERE id IN (
              '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
              '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b'))
     OR EXISTS (SELECT 1 FROM public.social_accounts WHERE id IN (
              '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
              '8a8a8a8a-bbbb-4111-8111-8a8a8a8a8a8a',
              '8b8b8b8b-aaaa-4111-8111-8b8b8b8b8b8b')) THEN
    RAISE EXCEPTION 'FAIL: unexpected pre-existing TikTok race fixture row';
  END IF;
END $tpr_precheck$;

-- ---------------------------------------------------------------------------
-- The fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', 'tiktok-race-a@example.invalid'),
  ('8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b', 'tiktok-race-b@example.invalid');

INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES
  ('8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', -1, -1, -1),
  ('8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b', -1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', 'tiktok', 'tt-race-a', 'race_a', 'fixture-token', true),
  ('8a8a8a8a-bbbb-4111-8111-8a8a8a8a8a8a', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', 'tiktok', 'tt-race-a2', 'race_a2', 'fixture-token', true),
  ('8b8b8b8b-aaaa-4111-8111-8b8b8b8b8b8b', '8b8b8b8b-2222-4222-8222-8b8b8b8b8b8b', 'tiktok', 'tt-race-b', 'race_b', 'fixture-token', true);

INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata) VALUES
  ('8c000001-0000-4000-8000-000000000001', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race one', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000002-0000-4000-8000-000000000002', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race two', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000003-0000-4000-8000-000000000003', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race three', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000004-0000-4000-8000-000000000004', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race four', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000005-0000-4000-8000-000000000005', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race five', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000006-0000-4000-8000-000000000006', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race six', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000007-0000-4000-8000-000000000007', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race seven', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid))),
  ('8c000008-0000-4000-8000-000000000008', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'race eight', jsonb_build_object('selected_account_ids', jsonb_build_array('8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'::uuid)));

INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id, state, caption)
VALUES ('8e000001-0000-4000-8000-000000000001', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
        '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'submitted', 'race three'),
       ('8e000002-0000-4000-8000-000000000002', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
        '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'submitted', 'race seven');

INSERT INTO public.tiktok_review_submissions
  (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode, time_zone,
   snapshot, consented_at, dispatch_state, provider_publish_id)
VALUES
  ('8f000001-0000-4000-8000-000000000001', '8e000001-0000-4000-8000-000000000001',
   '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 1,
   '8f100001-0000-4000-8000-000000000001', '8c000003-0000-4000-8000-000000000003', 'now', 'UTC',
   jsonb_build_object('caption', 'race three'), now(), 'unknown', 'publish-race-orphan'),
  ('8f000002-0000-4000-8000-000000000002', '8e000002-0000-4000-8000-000000000002',
   '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 1,
   '8f100002-0000-4000-8000-000000000002', '8c000007-0000-4000-8000-000000000007', 'now', 'UTC',
   jsonb_build_object('caption', 'race seven'), now(), 'publishing', 'publish-race-orphan2');

-- The table the sessions answer in. It is committed with the answer, so the
-- reading session does not need the writer's result set.
CREATE TABLE public.tiktok_race_outcomes (
  label text PRIMARY KEY,
  outcome text NOT NULL
);

-- ---------------------------------------------------------------------------
-- The signalling
--
-- A sequence is not transactional: a value taken inside a transaction that is
-- still open is visible to the other sessions at once. That is what the
-- holder needs: the lock is held, and the other session must be told about it
-- before the lock is released.
--
-- The barrier is a VALUE, never ALTER SEQUENCE ... RESTART: that statement
-- takes an ACCESS EXCLUSIVE lock on the sequence until its transaction
-- commits, and a holder that then calls nextval waits for ever on the very
-- session that is waiting for it.
--
-- The baseline CONSUMES a value, so the next nextval is always strictly
-- greater than it. Reading last_value alone is not enough: the first nextval
-- of a fresh sequence leaves last_value at its start, and a barrier that
-- compares against it would wait for a move that already happened.
-- ---------------------------------------------------------------------------
CREATE SEQUENCE public.tiktok_race_hold;
CREATE SEQUENCE public.tiktok_race_release;

CREATE FUNCTION public.tiktok_race_baseline(p_seq regclass)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_next bigint;
BEGIN
  EXECUTE format('SELECT nextval(%L)', p_seq::text) INTO v_next;
  RETURN v_next;
END;
$$;

CREATE FUNCTION public.tiktok_race_wait(p_seq regclass, p_after bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
  v_last bigint;
BEGIN
  FOR i IN 1..1200 LOOP
    EXECUTE format('SELECT last_value FROM public.%I', p_seq::text) INTO v_last;
    IF coalesce(v_last, 0) > p_after THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'the race signal % never moved past %', p_seq::text, p_after;
END;
$$;

-- THE DETERMINISTIC WAIT: the contender is released only once it is really
-- waiting on the holder's transaction. A contender that never blocks fails the
-- case loudly instead of measuring the absence of contention.
CREATE FUNCTION public.tiktok_race_wait_lock(p_holder_app text, p_contender_app text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  i integer;
BEGIN
  FOR i IN 1..200 LOOP
    IF EXISTS (
      SELECT 1
        FROM pg_catalog.pg_stat_activity AS c
       WHERE c.application_name = p_contender_app
         AND c.wait_event_type = 'Lock'
         AND c.wait_event IN ('transactionid', 'tuple', 'relation')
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

-- The canonical content a worker reads before video/init.
CREATE FUNCTION public.tiktok_race_content(p_post_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT jsonb_build_object(
    'user_id', p.user_id,
    'caption', p.caption,
    'media_file_ids', p.media_file_ids,
    'metadata', public.normalize_threads_internal_metadata(p.metadata),
    'platforms', p.platforms,
    'scheduled_at', p.scheduled_at,
    'publish_requested_at', p.publish_requested_at,
    'source', p.source
  )
  FROM public.posts p
 WHERE p.id = p_post_id;
$$;

-- The registration that HOLDS the parent lock after it recorded.
CREATE FUNCTION public.tiktok_race_record_hold(
  p_label text, p_post uuid, p_acct uuid, p_started timestamptz,
  p_publish text, p_content jsonb, p_targets uuid[]
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  v_result := public.record_tiktok_publish_attempt(
    p_post, p_acct, p_started, p_publish, '{}'::jsonb, p_content, NULL, p_targets,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
  v_outcome := coalesce(v_result ->> 'reason', 'recorded');
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_record_try(
  p_label text, p_post uuid, p_acct uuid, p_started timestamptz,
  p_publish text, p_content jsonb, p_targets uuid[]
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
BEGIN
  v_result := public.record_tiktok_publish_attempt(
    p_post, p_acct, p_started, p_publish, '{}'::jsonb, p_content, NULL, p_targets,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
  v_outcome := coalesce(v_result ->> 'reason', 'recorded');
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_review_record_try(
  p_label text, p_submission uuid, p_post uuid, p_acct uuid, p_started timestamptz,
  p_publish text, p_content jsonb
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
BEGIN
  v_result := public.record_tiktok_review_publish_attempt(
    p_submission, p_post, p_acct, p_started, p_publish, '{}'::jsonb, p_content, NULL, NULL,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
  v_outcome := coalesce(v_result ->> 'reason', 'recorded');
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_review_record_hold(
  p_label text, p_submission uuid, p_post uuid, p_acct uuid, p_started timestamptz,
  p_publish text, p_content jsonb
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  v_result := public.record_tiktok_review_publish_attempt(
    p_submission, p_post, p_acct, p_started, p_publish, '{}'::jsonb, p_content, NULL, NULL,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
  v_outcome := coalesce(v_result ->> 'reason', 'recorded');
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_orphan_hold(
  p_label text, p_submission uuid, p_post uuid, p_acct uuid, p_publish text
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  v_result := public.settle_tiktok_orphan_publish(p_submission, p_post, p_acct, p_publish, 'success');
  v_outcome := coalesce(v_result ->> 'reason', 'settled');
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_orphan_try(
  p_label text, p_submission uuid, p_post uuid, p_acct uuid, p_publish text
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
BEGIN
  v_result := public.settle_tiktok_orphan_publish(p_submission, p_post, p_acct, p_publish, 'success');
  v_outcome := coalesce(v_result ->> 'reason', 'settled');
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_settle_hold(
  p_label text, p_row uuid, p_publish text, p_acct uuid,
  p_status text, p_provider_post_id text, p_provider_post_url text, p_error text
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  v_result := public.settle_tiktok_publish_attempt(
    p_row, p_publish, p_acct, p_status, p_provider_post_id, p_provider_post_url, p_error);
  v_outcome := coalesce(v_result ->> 'reason', 'settled');
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

CREATE FUNCTION public.tiktok_race_settle_try(
  p_label text, p_row uuid, p_publish text, p_acct uuid,
  p_status text, p_provider_post_id text, p_provider_post_url text, p_error text
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
  v_outcome text;
BEGIN
  v_result := public.settle_tiktok_publish_attempt(
    p_row, p_publish, p_acct, p_status, p_provider_post_id, p_provider_post_url, p_error);
  v_outcome := coalesce(v_result ->> 'reason', 'settled');
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

-- A session reports the rollout mode it actually READ, so a case cannot pass
-- by measuring the mode of the transaction that drove it.
CREATE FUNCTION public.tiktok_race_observe_mode(p_label text)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_enabled boolean;
BEGIN
  v_enabled := public.post_public_guard_enabled();
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_enabled::text);
  RETURN v_enabled::text;
END;
$$;
-- A new claim replaces the attempt of a post while a superseded worker waits.
CREATE FUNCTION public.tiktok_race_replace_attempt_hold(p_label text, p_post uuid)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  UPDATE public.posts SET processing_started_at = now() WHERE id = p_post;
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, 'replaced');
  RETURN 'replaced';
END;
$$;

-- A pass that lost its lease: it waits for the release signal and only then
-- writes, so the other session has already taken the row over.
CREATE FUNCTION public.tiktok_race_reschedule_after_release(
  p_label text, p_row uuid, p_token uuid, p_next timestamptz, p_observation text
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_ok boolean;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  v_ok := public.reschedule_tiktok_publish_check(p_row, p_token, p_next, p_observation);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_ok::text);
  RETURN v_ok::text;
END;
$$;

-- The WORKER's closure of the fan-out, held open so the webhook settlement of
-- the same attempt has to wait for it.
CREATE FUNCTION public.tiktok_race_close_fanout_hold(
  p_label text, p_post uuid, p_started timestamptz, p_content jsonb, p_rows uuid[]
)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_closed jsonb;
  v_outcome text;
  v_release_base bigint := public.tiktok_race_baseline('public.tiktok_race_release'::regclass);
BEGIN
  v_closed := public.close_post_fanout(p_post, p_started, p_content, p_rows, ARRAY[]::uuid[]);
  v_outcome := coalesce(v_closed ->> 'error', 'closed') || ':' || coalesce(v_closed ->> 'ready', '?');
  PERFORM nextval('public.tiktok_race_hold');
  PERFORM public.tiktok_race_wait('public.tiktok_race_release'::regclass, v_release_base);
  INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES (p_label, v_outcome);
  RETURN v_outcome;
END;
$$;

REVOKE ALL ON FUNCTION public.tiktok_race_baseline(regclass), public.tiktok_race_wait(regclass, bigint),
  public.tiktok_race_wait_lock(text, text),
  public.tiktok_race_content(uuid),
  public.tiktok_race_record_hold(text, uuid, uuid, timestamptz, text, jsonb, uuid[]),
  public.tiktok_race_record_try(text, uuid, uuid, timestamptz, text, jsonb, uuid[]),
  public.tiktok_race_review_record_try(text, uuid, uuid, uuid, timestamptz, text, jsonb),
  public.tiktok_race_review_record_hold(text, uuid, uuid, uuid, timestamptz, text, jsonb),
  public.tiktok_race_orphan_hold(text, uuid, uuid, uuid, text),
  public.tiktok_race_orphan_try(text, uuid, uuid, uuid, text),
  public.tiktok_race_settle_hold(text, uuid, text, uuid, text, text, text, text),
  public.tiktok_race_settle_try(text, uuid, text, uuid, text, text, text, text),
  public.tiktok_race_replace_attempt_hold(text, uuid),
  public.tiktok_race_close_fanout_hold(text, uuid, timestamptz, jsonb, uuid[]),
  public.tiktok_race_observe_mode(text),
  public.tiktok_race_reschedule_after_release(text, uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- The fixtures must be visible to the other sessions.
COMMIT;

-- ---------------------------------------------------------------------------
-- The sessions
-- ---------------------------------------------------------------------------
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s1'
         ELSE 'postora_tiktok_race_s1'
       END AS tiktok_race_sess1_app \gset
SELECT CASE
         WHEN starts_with(coalesce(current_setting('application_name', true), ''), 'dbh_')
           THEN left(coalesce(current_setting('application_name', true), ''), 58) || '_s2'
         ELSE 'postora_tiktok_race_s2'
       END AS tiktok_race_sess2_app \gset

SELECT extensions.dblink_connect(
  'tiktok_race_a',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'tiktok_race_sess1_app'
);
SELECT extensions.dblink_connect(
  'tiktok_race_b',
  'dbname=' || current_database()
    || ' user=' || current_user
    || ' port=' || coalesce(nullif(btrim(current_setting('port', true)), ''), '5432')
    || ' host=' || CASE
         WHEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1)) <> ''
           THEN btrim(split_part(coalesce(current_setting('unix_socket_directories', true), ''), ',', 1))
         ELSE '127.0.0.1'
       END
    || ' application_name=' || :'tiktok_race_sess2_app'
);

-- ---------------------------------------------------------------------------
-- A. Concurrent registration: two workers, one destination.
-- ---------------------------------------------------------------------------
SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_record_hold(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'a-holder', '8c000001-0000-4000-8000-000000000001', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000001-0000-4000-8000-000000000001'),
  'publish-race-a', '8c000001-0000-4000-8000-000000000001',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_record_try(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'a-contender', '8c000001-0000-4000-8000-000000000001', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000001-0000-4000-8000-000000000001'),
  'publish-race-a-second', '8c000001-0000-4000-8000-000000000001',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $a$
DECLARE
  v_count integer;
  v_contender text;
BEGIN
  v_count := (SELECT count(*) FROM public.platform_posts
               WHERE post_id = '8c000001-0000-4000-8000-000000000001');
  v_contender := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'a-contender');
  ASSERT v_count = 1,
    format('A1 two concurrent registrations write exactly one row (got %s)', v_count);
  ASSERT v_contender = 'attempt_open',
    format('A2 the contender is refused with attempt_open (got %s)', v_contender);
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'a-holder') = 'recorded',
    'A3 the holder recorded';
END $a$;

-- ---------------------------------------------------------------------------
-- B. Lost acknowledgement: the same publish id from two sessions.
-- ---------------------------------------------------------------------------
SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_record_hold(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'b-holder', '8c000002-0000-4000-8000-000000000002', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000002-0000-4000-8000-000000000002'),
  'publish-race-b', '8c000002-0000-4000-8000-000000000002',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_record_try(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'b-contender', '8c000002-0000-4000-8000-000000000002', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000002-0000-4000-8000-000000000002'),
  'publish-race-b', '8c000002-0000-4000-8000-000000000002',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $b$
DECLARE
  v_count integer;
  v_contender text;
BEGIN
  v_count := (SELECT count(*) FROM public.platform_posts
               WHERE post_id = '8c000002-0000-4000-8000-000000000002');
  v_contender := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'b-contender');
  ASSERT v_count = 1,
    format('B1 a lost acknowledgement writes no second row (got %s)', v_count);
  ASSERT v_contender = 'replay',
    format('B2 the second session replays onto the same row (got %s)', v_contender);
END $b$;

-- ---------------------------------------------------------------------------
-- C. Concurrent review orphan settle and attempt registration.
-- ---------------------------------------------------------------------------
SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_orphan_hold(%L, %L, %L, %L, %L)',
  'c-holder', '8f000001-0000-4000-8000-000000000001', '8c000003-0000-4000-8000-000000000003',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'publish-race-orphan'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_review_record_try(%L, %L, %L, %L, %L, %L, public.tiktok_race_content(%L))',
  'c-contender', '8f000001-0000-4000-8000-000000000001', '8c000003-0000-4000-8000-000000000003',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000003-0000-4000-8000-000000000003'),
  'publish-race-orphan', '8c000003-0000-4000-8000-000000000003'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $c$
DECLARE
  v_count integer;
  v_contender text;
BEGIN
  v_count := (SELECT count(*) FROM public.platform_posts
               WHERE post_id = '8c000003-0000-4000-8000-000000000003'
                 AND platform = 'tiktok');
  v_contender := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'c-contender');
  ASSERT v_count = 1,
    format('C1 the orphan and the registration write exactly one row (got %s)', v_count);
  ASSERT v_contender IN ('attempt_open', 'attempt_changed'),
    format('C2 the registration after the orphan is refused (got %s)', v_contender);
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'c-holder') = 'settled',
    'C3 the orphan settled under the parent lock';
END $c$;

-- The other order: the registration wins the race and the orphan is refused.
SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_review_record_hold(%L, %L, %L, %L, %L, %L, public.tiktok_race_content(%L))',
  'c2-holder', '8f000002-0000-4000-8000-000000000002', '8c000007-0000-4000-8000-000000000007',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000007-0000-4000-8000-000000000007'),
  'publish-race-orphan2', '8c000007-0000-4000-8000-000000000007'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_orphan_try(%L, %L, %L, %L, %L)',
  'c2-contender', '8f000002-0000-4000-8000-000000000002', '8c000007-0000-4000-8000-000000000007',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'publish-race-orphan2'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $c2$
DECLARE
  v_count integer;
  v_contender text;
BEGIN
  v_count := (SELECT count(*) FROM public.platform_posts
               WHERE post_id = '8c000007-0000-4000-8000-000000000007'
                 AND platform = 'tiktok');
  v_contender := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'c2-contender');
  ASSERT v_count = 1,
    format('C4 the registration and the orphan write exactly one row (got %s)', v_count);
  ASSERT v_contender = 'target_exists',
    format('C5 the orphan after the registration is refused (got %s)', v_contender);
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'c2-holder') = 'recorded',
    'C6 the registration won the race';
  ASSERT (SELECT provider_publish_id FROM public.tiktok_review_submissions
           WHERE id = '8f000002-0000-4000-8000-000000000002') = 'publish-race-orphan2',
    'C7 the submission carries the publish id of its attempt row';
END $c2$;

-- ---------------------------------------------------------------------------
-- D. A stale lease writes nothing.
-- ---------------------------------------------------------------------------
SELECT public.record_tiktok_publish_attempt(
  '8c000004-0000-4000-8000-000000000004', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000004-0000-4000-8000-000000000004'),
  'publish-race-d', '{}'::jsonb, public.tiktok_race_content('8c000004-0000-4000-8000-000000000004'),
  NULL, ARRAY['8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a']::uuid[],
  (SELECT platform_user_id FROM public.social_accounts WHERE id = '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));

UPDATE public.platform_posts
   SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_check_at}',
       to_jsonb(now() - interval '1 minute'), true)
 WHERE post_id = '8c000004-0000-4000-8000-000000000004';

-- Session A claims the row and keeps the lease token.
SELECT extensions.dblink_send_query('tiktok_race_a',
  'SELECT platform_post_id, lease_token FROM public.claim_tiktok_publish_checks(10)');
SELECT * FROM extensions.dblink_get_result('tiktok_race_a')
  AS t(platform_post_id uuid, lease_token uuid) \gset a_
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(platform_post_id uuid, lease_token uuid);

-- The schedule BEFORE session B takes the row over.
INSERT INTO public.tiktok_race_outcomes (label, outcome)
SELECT 'd-schedule-before', response_data #>> '{tiktok_attempt,next_check_at}'
  FROM public.platform_posts WHERE id = :'a_platform_post_id'::uuid;
INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES ('d-a-token', :'a_lease_token');

DO $d_pre$
DECLARE
  v_token uuid;
BEGIN
  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004';
  ASSERT v_token IS NOT NULL, 'D1 session A holds a lease';
END $d_pre$;

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

-- Session A waits for the release signal, then writes under ITS token.
SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_reschedule_after_release(%L, %L, %L, now() + interval ''5 minutes'', %L)',
  'd-stale-writer',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004'),
  (SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid
     FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004'),
  'pending'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

-- The lease runs out and session B takes the row over.
UPDATE public.platform_posts
   SET response_data = jsonb_set(response_data, '{tiktok_attempt,claimed_until}',
       to_jsonb(now() - interval '1 second'), true)
 WHERE post_id = '8c000004-0000-4000-8000-000000000004';

SELECT extensions.dblink_send_query('tiktok_race_b',
  'SELECT platform_post_id, lease_token FROM public.claim_tiktok_publish_checks(10)');
SELECT * FROM extensions.dblink_get_result('tiktok_race_b')
  AS t(platform_post_id uuid, lease_token uuid) \gset b_
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(platform_post_id uuid, lease_token uuid);

INSERT INTO public.tiktok_race_outcomes (label, outcome) VALUES ('d-b-token', :'b_lease_token');
INSERT INTO public.tiktok_race_outcomes (label, outcome)
SELECT 'd-schedule-after', response_data #>> '{tiktok_attempt,next_check_at}'
  FROM public.platform_posts WHERE id = :'a_platform_post_id'::uuid;
INSERT INTO public.tiktok_race_outcomes (label, outcome)
SELECT 'd-stored-token', response_data #>> '{tiktok_attempt,lease_token}'
  FROM public.platform_posts WHERE id = :'a_platform_post_id'::uuid;

SELECT nextval('public.tiktok_race_release');
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);

DO $d$
DECLARE
  v_stale text;
  v_a text;
  v_b text;
  v_stored text;
  v_before text;
  v_after text;
BEGIN
  v_stale := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-stale-writer');
  ASSERT v_stale = 'false',
    format('D2 a pass whose lease was replaced writes nothing (got %s)', v_stale);
  ASSERT (SELECT (response_data #>> '{tiktok_attempt,checks}')::integer = 0
            FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004'),
    'D3 the replaced lease left the schedule untouched';

  -- Session B really took the row over, with a token of its own.
  v_a := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-a-token');
  v_b := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-b-token');
  v_stored := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-stored-token');
  ASSERT v_b IS NOT NULL AND v_b <> v_a,
    format('D4 session B holds a DISTINCT token (a=%s b=%s)', v_a, v_b);
  ASSERT v_stored = v_b,
    format('D5 the stored lease is the live one (stored=%s b=%s)', v_stored, v_b);

  -- Taking a lease must not move the schedule.
  v_before := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-schedule-before');
  v_after := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'd-schedule-after');
  ASSERT v_before IS NOT DISTINCT FROM v_after,
    format('D6 the takeover left the schedule untouched (%s -> %s)', v_before, v_after);
END $d$;

-- ---------------------------------------------------------------------------
-- E. Delayed status versus webhook: two contradicting settlements.
-- ---------------------------------------------------------------------------
DO $e_pre$
DECLARE
  v_row uuid;
BEGIN
  SELECT id INTO v_row FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004';
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}',
         (response_data -> 'tiktok_attempt') || jsonb_build_object('claimed_until', NULL, 'lease_token', NULL), true)
   WHERE id = v_row;
END $e_pre$;

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

-- Session A is the WEBHOOK: it settles as published and holds the parent.
SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_settle_hold(%L, %L, %L, %L, %L, %L, %L, %L)',
  'e-webhook',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004'),
  'publish-race-d', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'success', 'video-race',
  'https://www.tiktok.com/@race_a/video/video-race', NULL));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

-- Session B is the delayed STATUS read: it says the publish failed.
SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_settle_try(%L, %L, %L, %L, %L, %L, %L, %L)',
  'e-status',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000004-0000-4000-8000-000000000004'),
  'publish-race-d', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'failed', NULL, NULL,
  'TikTok publish failed: reason'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $e$
DECLARE
  v_status text;
  v_late text;
BEGIN
  v_status := (SELECT status FROM public.platform_posts
                WHERE post_id = '8c000004-0000-4000-8000-000000000004');
  v_late := (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'e-status');
  ASSERT v_status = 'success',
    format('E1 the first settlement wins (got %s)', v_status);
  ASSERT v_late = 'already_terminal',
    format('E2 the contradicting settlement reads the stored winner (got %s)', v_late);
  ASSERT (SELECT status FROM public.posts WHERE id = '8c000004-0000-4000-8000-000000000004') = 'completed',
    'E3 the parent rolled up exactly once';
END $e$;

-- ---------------------------------------------------------------------------
-- F. A superseded worker, in BOTH public guard modes.
--
-- The fence is the SQL, not the rollout switch: whatever the public guard
-- says, a worker whose claim was replaced cannot record.
--
-- The mode is COMMITTED before the sessions look at it - a setting written
-- inside the transaction that drives the race is invisible to the other
-- backends, so the case would measure the previous mode - and each session
-- reports the mode it actually read.
-- ---------------------------------------------------------------------------

-- Mode OFF, committed.
UPDATE public.app_settings
   SET value = jsonb_build_object('mode', 'creation_date', 'public_guard', false)
 WHERE key = 'post_quota_rollout';

SELECT extensions.dblink_send_query('tiktok_race_a', 'SELECT public.tiktok_race_observe_mode(''f-mode-a-off'')');
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT extensions.dblink_send_query('tiktok_race_b', 'SELECT public.tiktok_race_observe_mode(''f-mode-b-off'')');
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_replace_attempt_hold(%L, %L)',
  'f-holder-off', '8c000005-0000-4000-8000-000000000005'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_record_try(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'f-contender-off', '8c000005-0000-4000-8000-000000000005',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000005-0000-4000-8000-000000000005'),
  'publish-race-f-off', '8c000005-0000-4000-8000-000000000005',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $f_off$
BEGIN
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-contender-off') = 'attempt_changed',
    'F1 the superseded worker is refused with the public guard off';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = '8c000005-0000-4000-8000-000000000005') = 0,
    'F2 the superseded worker wrote no row with the public guard off';
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-mode-a-off') = 'false',
    'F3 session A read the guard as off';
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-mode-b-off') = 'false',
    'F3 session B read the guard as off';
END $f_off$;

-- Mode ON, committed.
UPDATE public.app_settings
   SET value = jsonb_build_object('mode', 'creation_date', 'public_guard', true)
 WHERE key = 'post_quota_rollout';

SELECT extensions.dblink_send_query('tiktok_race_a', 'SELECT public.tiktok_race_observe_mode(''f-mode-a-on'')');
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT extensions.dblink_send_query('tiktok_race_b', 'SELECT public.tiktok_race_observe_mode(''f-mode-b-on'')');
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_replace_attempt_hold(%L, %L)',
  'f-holder-on', '8c000006-0000-4000-8000-000000000006'));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_record_try(%L, %L, %L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'f-contender-on', '8c000006-0000-4000-8000-000000000006',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000006-0000-4000-8000-000000000006'),
  'publish-race-f-on', '8c000006-0000-4000-8000-000000000006',
  '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a'));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $f_on$
BEGIN
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-contender-on') = 'attempt_changed',
    'F4 the superseded worker is refused with the public guard on';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = '8c000006-0000-4000-8000-000000000006') = 0,
    'F5 the superseded worker wrote no row with the public guard on';
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-mode-a-on') = 'true',
    'F6 session A read the guard as on';
  ASSERT (SELECT outcome FROM public.tiktok_race_outcomes WHERE label = 'f-mode-b-on') = 'true',
    'F6 session B read the guard as on';
END $f_on$;

-- The setting goes back to what the migration ships, committed.
UPDATE public.app_settings
   SET value = jsonb_build_object('mode', 'creation_date', 'public_guard', false)
 WHERE key = 'post_quota_rollout';

-- ---------------------------------------------------------------------------
-- H. The two claims share one lease.
--
-- A row the event claim holds is not handed to the polling claim, even when the
-- account is reactivated while that lease is live - and it becomes pollable
-- again as soon as the lease is handed back.
-- ---------------------------------------------------------------------------
DO $h_pre$
DECLARE
  v_post uuid := '8c000009-0000-4000-8000-000000000009';
  v_acct uuid := '8a8a8a8a-bbbb-4111-8111-8a8a8a8a8a8a';
  v_started timestamptz;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing',
          now() - interval '20 minutes', 'shared lease',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.record_tiktok_publish_attempt(
    v_post, v_acct, v_started, 'publish-race-h', '{}'::jsonb,
    public.tiktok_race_content(v_post), NULL, ARRAY[v_acct],
    (SELECT platform_user_id FROM public.social_accounts WHERE id = v_acct));
  -- An inactive account makes the row event work, not polling work.
  UPDATE public.social_accounts SET is_active = false WHERE id = v_acct;
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_event_check_at}',
         to_jsonb(now() - interval '1 minute'), true)
   WHERE post_id = v_post;
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  VALUES ('post.publish.complete', 'tt-race-a2', 'publish-race-h', 1000);
END $h_pre$;

DO $h$
DECLARE
  v_claimed uuid[];
  v_row uuid;
  v_token uuid;
BEGIN
  v_row := (SELECT id FROM public.platform_posts WHERE post_id = '8c000009-0000-4000-8000-000000000009');
  SELECT array_agg(platform_post_id) INTO v_claimed FROM public.claim_tiktok_publish_event_work(10);
  ASSERT v_claimed @> ARRAY[v_row],
    format('H1 the event claim takes the inactive-account row (got %s)', v_claimed);

  -- The account comes back while the event claim holds the lease.
  UPDATE public.social_accounts SET is_active = true
   WHERE id = '8a8a8a8a-bbbb-4111-8111-8a8a8a8a8a8a';
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_check_at}',
         to_jsonb(now() - interval '1 minute'), true)
   WHERE id = v_row;

  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.id = v_row) = 0,
    'H2 the polling claim does not take a row the event claim holds';

  -- The hand-back makes it pollable again.
  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_row;
  ASSERT public.reschedule_tiktok_publish_event_check(v_row, v_token, now() + interval '1 minute', 'none'),
    'H3 the event hand-back releases the shared lease';
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.id = v_row) = 1,
    'H4 the row is pollable once the shared lease is back';
END $h$;

-- ---------------------------------------------------------------------------
-- G. The worker's closure and the webhook settlement compete for one attempt.
--
-- The worker closes the fan-out while the row is still pending, and the signed
-- webhook settles that row in the same instant. Both take the parent lock, so
-- one waits for the other: the closure must not lose the settlement, and the
-- settlement must not close a second fan-out.
-- ---------------------------------------------------------------------------
DO $g_pre$
DECLARE
  v_post uuid := '8c000008-0000-4000-8000-000000000008';
  v_acct uuid := '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a';
  v_started timestamptz;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, public.tiktok_race_content(v_post), ARRAY[v_acct], ARRAY[]::uuid[]);
  PERFORM public.record_tiktok_publish_attempt(
    v_post, v_acct, v_started, 'publish-race-g', '{}'::jsonb,
    public.tiktok_race_content(v_post), NULL, ARRAY[v_acct],
    (SELECT platform_user_id FROM public.social_accounts WHERE id = v_acct));
END $g_pre$;

-- A correct fan-out claim skips a locked row rather than waiting at the barrier.
DO $g_claim$
DECLARE
  v_row uuid := (SELECT id FROM public.platform_posts WHERE post_id = '8c000008-0000-4000-8000-000000000008');
  v_query text := format('SELECT lease_token FROM public.claim_tiktok_publish_fanout_work(10) WHERE platform_post_id = %L', v_row);
  v_token_a uuid;
  v_token_b uuid;
  v_release text;
  v_released boolean;
  v_before jsonb;
BEGIN
  PERFORM extensions.dblink_exec('tiktok_race_a', 'BEGIN');
  SELECT lease_token INTO STRICT v_token_a FROM extensions.dblink('tiktok_race_a', v_query) AS t(lease_token uuid);
  PERFORM extensions.dblink_exec('tiktok_race_b', 'SET lock_timeout = ''2 seconds''');
  ASSERT NOT EXISTS (SELECT 1 FROM extensions.dblink('tiktok_race_b', v_query) AS t(lease_token uuid)),
    'G0 session B skips the row locked by session A';
  PERFORM extensions.dblink_exec('tiktok_race_b', 'RESET lock_timeout');
  PERFORM extensions.dblink_exec('tiktok_race_a', 'COMMIT');

  PERFORM extensions.dblink_exec('tiktok_race_a', format(
    'UPDATE public.platform_posts SET response_data = jsonb_set(response_data, ''{tiktok_attempt,fanout_claimed_until}'',
       to_jsonb(now() - interval ''1 second''), true) WHERE id = %L', v_row));
  v_release := format('SELECT public.release_tiktok_publish_fanout_claim(%L, %L, now() + interval ''10 minutes'', %L)',
                      v_row, v_token_a, 'stale');
  SELECT released INTO STRICT v_released FROM extensions.dblink('tiktok_race_a', v_release) AS t(released boolean);
  ASSERT v_released IS FALSE, 'G0 session A cannot release its expired lease';

  SELECT lease_token INTO STRICT v_token_b FROM extensions.dblink('tiktok_race_b', v_query) AS t(lease_token uuid);
  ASSERT v_token_b IS NOT NULL AND v_token_a IS NOT NULL AND v_token_b <> v_token_a,
    'G0 session B takes over with a distinct lease';
  SELECT response_data INTO STRICT v_before FROM public.platform_posts WHERE id = v_row;
  ASSERT v_before #>> '{tiktok_attempt,fanout_lease_token}' = v_token_b::text,
    'G0 session B holds the stored lease';
  SELECT released INTO STRICT v_released FROM extensions.dblink('tiktok_race_a', v_release) AS t(released boolean);
  ASSERT v_released IS FALSE
     AND (SELECT response_data FROM public.platform_posts WHERE id = v_row) IS NOT DISTINCT FROM v_before,
    'G0 an old worker cannot change the replacement lease or schedule';
END $g_claim$;

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_close_fanout_hold(%L, %L, %L, public.tiktok_race_content(%L), ARRAY[%L]::uuid[])',
  'g-worker', '8c000008-0000-4000-8000-000000000008',
  (SELECT processing_started_at FROM public.posts WHERE id = '8c000008-0000-4000-8000-000000000008'),
  '8c000008-0000-4000-8000-000000000008',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000008-0000-4000-8000-000000000008')));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

SELECT extensions.dblink_send_query('tiktok_race_b', format(
  'SELECT public.tiktok_race_settle_try(%L, %L, %L, %L, %L, %L, %L, %L)',
  'g-webhook',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000008-0000-4000-8000-000000000008'),
  'publish-race-g', '8a8a8a8a-aaaa-4111-8111-8a8a8a8a8a8a', 'success', 'video-race-g', NULL, NULL));
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(outcome text);

DO $g$
DECLARE
  v_rows integer;
  v_claim jsonb;
BEGIN
  v_rows := (SELECT count(*) FROM public.platform_posts
              WHERE post_id = '8c000008-0000-4000-8000-000000000008');
  ASSERT v_rows = 1,
    format('G1 the closure and the settlement write exactly one row (got %s)', v_rows);
  ASSERT (SELECT status FROM public.platform_posts
           WHERE post_id = '8c000008-0000-4000-8000-000000000008') = 'success',
    'G2 the settlement is not lost behind the closure';
  ASSERT (SELECT status FROM public.posts WHERE id = '8c000008-0000-4000-8000-000000000008') = 'completed',
    'G3 the parent rolls up once the row is terminal';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,ready}'
            FROM public.posts WHERE id = '8c000008-0000-4000-8000-000000000008') = 'true',
    'G4 exactly one final notification is readied';
  v_claim := public.claim_legacy_notification_candidate(
    '8c000008-0000-4000-8000-000000000008',
    (SELECT processing_started_at FROM public.posts WHERE id = '8c000008-0000-4000-8000-000000000008'),
    public.tiktok_race_content('8c000008-0000-4000-8000-000000000008'));
  ASSERT (v_claim ->> 'claimed') = 'true', 'G5 the notification is claimable';
  v_claim := public.claim_legacy_notification_candidate(
    '8c000008-0000-4000-8000-000000000008',
    (SELECT processing_started_at FROM public.posts WHERE id = '8c000008-0000-4000-8000-000000000008'),
    public.tiktok_race_content('8c000008-0000-4000-8000-000000000008'));
  ASSERT (v_claim ->> 'claimed') = 'false', 'G5 the notification is delivered once';
END $g$;

-- ---------------------------------------------------------------------------
-- ---------------------------------------------------------------------------
-- I. The settlement and the account deletion race.
--
-- The settlement moves the receipt with the row; the deletion removes the row
-- with the account. Whichever wins, the receipt has to end up with the
-- settled outcome and the retry fence has to survive.
-- ---------------------------------------------------------------------------
DO $i_pre$
DECLARE
  v_post uuid := '8c000010-0000-4000-8000-000000000010';
  v_acct uuid := '8a8a8a8a-ffff-4111-8111-8a8a8a8a8a8a';
  v_started timestamptz;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', 'tiktok', 'tt-race-i', 'race_i', 'fixture-token', true);
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a', ARRAY['tiktok'], 'processing',
          now() - interval '20 minutes', 'race i',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.record_tiktok_publish_attempt(
    v_post, v_acct, v_started, 'publish-race-i', '{}'::jsonb,
    public.tiktok_race_content(v_post), NULL, ARRAY[v_acct],
    (SELECT platform_user_id FROM public.social_accounts WHERE id = v_acct));
END $i_pre$;

SELECT public.tiktok_race_baseline('public.tiktok_race_hold'::regclass) AS hold_base \gset

-- Session A settles the attempt and holds the parent.
SELECT extensions.dblink_send_query('tiktok_race_a', format(
  'SELECT public.tiktok_race_settle_hold(%L, %L, %L, %L, %L, %L, %L, %L)',
  'i-settle',
  (SELECT id FROM public.platform_posts WHERE post_id = '8c000010-0000-4000-8000-000000000010'),
  'publish-race-i', '8a8a8a8a-ffff-4111-8111-8a8a8a8a8a8a', 'success', 'video-race-i', NULL, NULL));
SELECT public.tiktok_race_wait('public.tiktok_race_hold'::regclass, :'hold_base');

-- Session B disconnects the account while the settlement is open.
SELECT extensions.dblink_send_query('tiktok_race_b',
  'DELETE FROM public.social_accounts WHERE id = ''8a8a8a8a-ffff-4111-8111-8a8a8a8a8a8a''');
SELECT public.tiktok_race_wait_lock(:'tiktok_race_sess1_app', :'tiktok_race_sess2_app');
SELECT nextval('public.tiktok_race_release');

SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS t(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_a') AS drained(outcome text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS t(deleted text);
SELECT * FROM extensions.dblink_get_result('tiktok_race_b') AS drained(deleted text);

DO $i$
DECLARE
  v_receipts integer;
  v_outcome text;
  v_reason text;
BEGIN
  v_receipts := (SELECT count(*) FROM public.tiktok_publish_attempt_receipts
                  WHERE post_id = '8c000010-0000-4000-8000-000000000010');
  ASSERT v_receipts = 1,
    format('I1 the receipt survives the deletion (got %s)', v_receipts);
  v_outcome := (SELECT outcome FROM public.tiktok_publish_attempt_receipts
                 WHERE post_id = '8c000010-0000-4000-8000-000000000010');
  ASSERT v_outcome = 'success',
    format('I2 the receipt carries the settled outcome (got %s)', v_outcome);
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = '8c000010-0000-4000-8000-000000000010') = 0,
    'I3 the result row went with the account';

  -- The retry fence survives the deletion.
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES ('8a8a8a8a-ffff-4111-8111-8a8a8a8a8a8b', '8a8a8a8a-1111-4111-8111-8a8a8a8a8a8a',
          'tiktok', 'tt-race-i', 'race_i', 'fixture-token', true);
  v_reason := public.post_retry_block_reason('8c000010-0000-4000-8000-000000000010',
                                             '8a8a8a8a-ffff-4111-8111-8a8a8a8a8a8b');
  ASSERT v_reason = 'publish_outcome_protected',
    format('I4 a reconnect with the same identity is still refused (got %s)', v_reason);
END $i$;


-- The teardown
-- ---------------------------------------------------------------------------
SELECT extensions.dblink_disconnect('tiktok_race_a');
SELECT extensions.dblink_disconnect('tiktok_race_b');

SELECT pg_temp.tpr_cleanup_fixtures();

DO $tpr_suite_unlock$
DECLARE
  v_released boolean;
BEGIN
  v_released := pg_advisory_unlock(hashtext('tiktok_publish_attempts_races_suite'), 1);
  IF NOT v_released THEN
    RAISE EXCEPTION 'FAIL: the suite advisory lock was not held, so the lock accounting is broken';
  END IF;
END $tpr_suite_unlock$;

\echo '=== tiktok_publish_attempts_races: ALL CHECKS PASSED ==='