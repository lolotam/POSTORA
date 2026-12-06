-- ============================================================================
-- supabase/tests/ai_image_admission_concurrency.sql
-- Real multi-session races for admit_ai_image_request
-- (migration 20261206120000_ai_image_plan_limits_free_trial.sql).
--
-- WHY A SEPARATE FILE. ai_image_admission.sql runs in ONE rolled-back
-- transaction, which cannot prove locking: two sessions are needed, and each
-- must see the other's COMMITTED rows. This suite commits its fixtures, races
-- the sessions through dblink (the pattern of
-- whatsapp_account_operation_claims.sql, block X), and deletes the fixtures at
-- the end. Deleting an auth.users row cascades to api_logs, the jobs, their
-- payloads, the admissions and the trial counter.
--
--   R1  a session that holds the user's advisory lock blocks a second
--       admission (observed in pg_stat_activity, never assumed); after the
--       holder commits, the waiter sees the holder's rows and refuses
--   R2  30 parallel admissions, one Pro user, distinct request ids:
--       exactly 10 admitted, 20 rate_limited, 10 api_logs rows
--   R3  30 parallel admissions, one Business user: exactly 20 admitted
--   R4  10 parallel admissions, one Free user: exactly 3 admitted, the rest
--       trial_exhausted, images_used = 3
--   R5  10 parallel admissions with the SAME request id: 1 admitted, 9
--       replayed, one job, one ledger row, one log row
--   R6  a held lock on one user never blocks another user
--
-- The sessions connect as the current user, so this runs under the same
-- trust arrangement as the other dblink suites. Every wait is bounded; a
-- wait that is not observed fails the suite instead of hanging it.
-- ============================================================================
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- Committed fixtures. Plans use fixed ids and DO NOTHING on a slug clash, so
-- a database that already holds plan rows keeps its own; the lookups below go
-- by slug and the cleanup removes only the ids created here.
-- ---------------------------------------------------------------------------
INSERT INTO public.subscription_plans (id, name, slug, price_monthly, is_active, sort_order)
VALUES ('a1a20001-0000-4000-8000-000000000001', 'AIA race Pro', 'pro', 19, true, 2),
       ('a1a20001-0000-4000-8000-000000000002', 'AIA race Business', 'business', 49, true, 3)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO auth.users (id, email)
SELECT ('a1a20000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'aia-race-' || n || '@example.invalid'
  FROM generate_series(1, 7) AS n
ON CONFLICT (id) DO NOTHING;

-- 1 pro (R2)   2 business (R3)   3 free (R4)   4 pro (R5)   5 pro (R1)   6 pro (R6 holder)   7 pro (R6 other)
INSERT INTO public.user_subscriptions (user_id, plan_id, status, current_period_end)
SELECT ('a1a20000-0000-4000-8000-' || lpad(u.n::text, 12, '0'))::uuid, sp.id, 'active', now() + interval '30 days'
  FROM (VALUES (1, 'pro'), (2, 'business'), (4, 'pro'), (5, 'pro'), (6, 'pro'), (7, 'pro')) AS u(n, slug)
  JOIN public.subscription_plans sp ON sp.slug = u.slug;

-- ===========================================================================
-- R1  the advisory lock is real, and the waiter sees the holder's commit
-- ===========================================================================
SELECT extensions.dblink_connect('aia_hold', format('dbname=%s user=%s application_name=aia_race_hold', current_database(), current_user));
SELECT extensions.dblink_connect('aia_wait', format('dbname=%s user=%s application_name=aia_race_wait', current_database(), current_user));

DO $r1$
DECLARE
  v_user      uuid := 'a1a20000-0000-4000-8000-000000000005';
  v_hold_pid  integer;
  v_wait_pid  integer;
  v_deadline  timestamptz;
  v_wait_type text;
  v_wait_evt  text;
  v_res       jsonb;
  v_logs      integer;
BEGIN
  SELECT pid INTO v_hold_pid FROM extensions.dblink('aia_hold', 'SELECT pg_backend_pid()') AS t(pid int);
  SELECT pid INTO v_wait_pid FROM extensions.dblink('aia_wait', 'SELECT pg_backend_pid()') AS t(pid int);

  -- The holder takes the user's admission lock and fills the hourly window
  -- (ten attempts) inside its still-open transaction.
  PERFORM extensions.dblink_exec('aia_hold', 'BEGIN');
  PERFORM * FROM extensions.dblink('aia_hold',
    format('SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(%L, 0))) AS s', 'ai_image_admission:' || v_user::text))
    AS t(ok int);
  PERFORM extensions.dblink_exec('aia_hold', format(
    'INSERT INTO public.api_logs (user_id, endpoint, method, status_code, ip_address) '
    'SELECT %L::uuid, ''generate-image'', ''POST'', 200, ''0.0.0.0'' FROM generate_series(1, 10)', v_user));

  PERFORM extensions.dblink_send_query('aia_wait', format(
    'SELECT public.admit_ai_image_request(%L::uuid, %L, false, NULL::text, NULL::jsonb, NULL::jsonb)',
    v_user, 'race-lock-0001'));

  v_deadline := clock_timestamp() + interval '5 seconds';
  LOOP
    SELECT wait_event_type, wait_event INTO v_wait_type, v_wait_evt FROM pg_stat_activity WHERE pid = v_wait_pid;
    EXIT WHEN (v_wait_type = 'Lock' AND v_hold_pid = ANY (pg_blocking_pids(v_wait_pid))) OR clock_timestamp() >= v_deadline;
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_wait_type = 'Lock' AND v_wait_evt = 'advisory',
    format('R1 the second admission must wait on an advisory lock (saw %s / %s)', v_wait_type, v_wait_evt);
  ASSERT v_hold_pid = ANY (pg_blocking_pids(v_wait_pid)), 'R1 the lock holder must be the blocker';
  ASSERT extensions.dblink_is_busy('aia_wait') = 1, 'R1 the waiter has not returned while the lock is held';

  PERFORM extensions.dblink_exec('aia_hold', 'COMMIT');
  SELECT res INTO v_res FROM extensions.dblink_get_result('aia_wait') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('aia_wait') AS t(res jsonb);

  ASSERT v_res ->> 'outcome' = 'rate_limited' AND v_res ->> 'block_reason' = 'hourly',
    format('R1 after the holder commits the waiter sees its ten rows and refuses: %s', v_res);
  SELECT count(*) INTO v_logs FROM public.api_logs WHERE user_id = v_user AND endpoint = 'generate-image';
  ASSERT v_logs = 10, format('R1 the refused admission added no log row (found %s)', v_logs);
END
$r1$;

-- ===========================================================================
-- R2 / R3  thirty parallel admissions, distinct request ids
-- ===========================================================================
CREATE FUNCTION pg_temp.aia_race(p_user uuid, p_n integer, p_tag text, p_async boolean, p_same_request boolean)
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_conn  text := format('dbname=%s user=%s application_name=aia_race_%s', current_database(), current_user, p_tag);
  v_name  text;
  v_req   text;
  v_res   jsonb;
  v_out   jsonb := '{}'::jsonb;
  v_outcome text;
  i       integer;
BEGIN
  FOR i IN 1..p_n LOOP
    PERFORM extensions.dblink_connect(format('aia_%s_%s', p_tag, i), v_conn);
  END LOOP;
  -- Send everything before reading anything, so the sessions really overlap.
  FOR i IN 1..p_n LOOP
    v_req := CASE WHEN p_same_request THEN 'race-same-request' ELSE format('race-%s-%s', p_tag, lpad(i::text, 4, '0')) END;
    -- %L, not %s: format() renders a boolean through its output function
    -- as 'f'/'t', and a jsonb as bare JSON, so the remote statement would
    -- read them as a column name and as invalid SQL.
    PERFORM extensions.dblink_send_query(format('aia_%s_%s', p_tag, i), format(
      'SELECT public.admit_ai_image_request(%L::uuid, %L, %L::boolean, NULL::text, %L::jsonb, ''[]''::jsonb)',
      p_user, v_req,
      CASE WHEN p_async THEN 'true' ELSE 'false' END,
      CASE WHEN p_async THEN '{"prompt":"race"}'::jsonb ELSE NULL END));
  END LOOP;
  FOR i IN 1..p_n LOOP
    v_name := format('aia_%s_%s', p_tag, i);
    SELECT res INTO v_res FROM extensions.dblink_get_result(v_name) AS t(res jsonb);
    PERFORM * FROM extensions.dblink_get_result(v_name) AS t(res jsonb);
    v_outcome := v_res ->> 'outcome';
    v_out := jsonb_set(v_out, ARRAY[v_outcome], to_jsonb(COALESCE((v_out ->> v_outcome)::integer, 0) + 1));
    PERFORM extensions.dblink_disconnect(v_name);
  END LOOP;
  RETURN v_out;
END $$;

DO $r2$
DECLARE
  v_user uuid := 'a1a20000-0000-4000-8000-000000000001';
  v_out  jsonb;
BEGIN
  v_out := pg_temp.aia_race(v_user, 30, 'pro', false, false);
  ASSERT v_out = '{"admitted": 10, "rate_limited": 20}'::jsonb, format('R2 Pro hourly cap under 30 parallel calls: %s', v_out);
  ASSERT (SELECT count(*) FROM public.api_logs WHERE user_id = v_user AND endpoint = 'generate-image') = 10,
    'R2 exactly ten log rows: the refused calls wrote none';
  ASSERT (SELECT count(*) FROM public.ai_image_admissions WHERE user_id = v_user) = 10, 'R2 exactly ten ledger rows';
END
$r2$;

DO $r3$
DECLARE
  v_user uuid := 'a1a20000-0000-4000-8000-000000000002';
  v_out  jsonb;
BEGIN
  v_out := pg_temp.aia_race(v_user, 30, 'biz', false, false);
  ASSERT v_out = '{"admitted": 20, "rate_limited": 10}'::jsonb, format('R3 Business hourly cap under 30 parallel calls: %s', v_out);
  ASSERT (SELECT count(*) FROM public.api_logs WHERE user_id = v_user AND endpoint = 'generate-image') = 20,
    'R3 exactly twenty log rows';
END
$r3$;

-- ===========================================================================
-- R4  the Free lifetime trial under ten parallel calls
-- ===========================================================================
DO $r4$
DECLARE
  v_user uuid := 'a1a20000-0000-4000-8000-000000000003';
  v_out  jsonb;
BEGIN
  v_out := pg_temp.aia_race(v_user, 10, 'free', false, false);
  ASSERT v_out = '{"admitted": 3, "trial_exhausted": 7}'::jsonb, format('R4 three trial images, then exhausted: %s', v_out);
  ASSERT (SELECT images_used FROM public.ai_image_trial_usage WHERE user_id = v_user) = 3, 'R4 images_used is exactly 3';
  ASSERT (SELECT count(*) FROM public.api_logs WHERE user_id = v_user AND endpoint = 'generate-image') = 3,
    'R4 exactly three log rows';
END
$r4$;

-- ===========================================================================
-- R5  the same request id ten times: one admission, one job, nine replays
-- ===========================================================================
DO $r5$
DECLARE
  v_user uuid := 'a1a20000-0000-4000-8000-000000000004';
  v_out  jsonb;
BEGIN
  v_out := pg_temp.aia_race(v_user, 10, 'same', true, true);
  ASSERT v_out = '{"admitted": 1, "replayed": 9}'::jsonb, format('R5 one admitted, nine replayed: %s', v_out);
  ASSERT (SELECT count(*) FROM public.ai_generation_jobs WHERE user_id = v_user) = 1, 'R5 exactly one job';
  ASSERT (SELECT count(*) FROM public.ai_image_job_payloads p JOIN public.ai_generation_jobs j ON j.id = p.job_id
           WHERE j.user_id = v_user) = 1, 'R5 exactly one payload';
  ASSERT (SELECT count(*) FROM public.ai_image_admissions WHERE user_id = v_user) = 1, 'R5 exactly one ledger row';
  ASSERT (SELECT count(*) FROM public.api_logs WHERE user_id = v_user AND endpoint = 'generate-image') = 1,
    'R5 exactly one log row';
END
$r5$;

-- ===========================================================================
-- R6  one user's held lock never blocks another user
-- ===========================================================================
DO $r6$
DECLARE
  v_holder uuid := 'a1a20000-0000-4000-8000-000000000006';
  v_other  uuid := 'a1a20000-0000-4000-8000-000000000007';
  v_deadline timestamptz;
  v_res    jsonb;
BEGIN
  PERFORM extensions.dblink_exec('aia_hold', 'BEGIN');
  PERFORM * FROM extensions.dblink('aia_hold',
    format('SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(%L, 0))) AS s', 'ai_image_admission:' || v_holder::text))
    AS t(ok int);

  PERFORM extensions.dblink_send_query('aia_wait', format(
    'SELECT public.admit_ai_image_request(%L::uuid, %L, false, NULL::text, NULL::jsonb, NULL::jsonb)',
    v_other, 'race-other-0001'));
  v_deadline := clock_timestamp() + interval '5 seconds';
  WHILE extensions.dblink_is_busy('aia_wait') = 1 AND clock_timestamp() < v_deadline LOOP
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT extensions.dblink_is_busy('aia_wait') = 0, 'R6 the other user''s admission must finish while the first user''s lock is held';
  SELECT res INTO v_res FROM extensions.dblink_get_result('aia_wait') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('aia_wait') AS t(res jsonb);
  ASSERT v_res ->> 'outcome' = 'admitted', format('R6 the other user was admitted: %s', v_res);

  PERFORM extensions.dblink_exec('aia_hold', 'ROLLBACK');
END
$r6$;

SELECT extensions.dblink_disconnect('aia_hold');
SELECT extensions.dblink_disconnect('aia_wait');

-- ---------------------------------------------------------------------------
-- Cleanup: the user rows take their logs, jobs, payloads, ledger rows,
-- subscriptions and trial counters with them.
-- ---------------------------------------------------------------------------
DELETE FROM auth.users WHERE id IN (
  SELECT ('a1a20000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid FROM generate_series(1, 7) AS n);
DELETE FROM public.subscription_plans
 WHERE id IN ('a1a20001-0000-4000-8000-000000000001', 'a1a20001-0000-4000-8000-000000000002');

\echo '=== ai_image_admission_concurrency: ALL CHECKS PASSED ==='
