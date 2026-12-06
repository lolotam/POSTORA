-- ============================================================================
-- supabase/tests/ai_image_admission.sql
-- AI image plan limits and the Free lifetime trial
-- (migration 20261206120000_ai_image_plan_limits_free_trial.sql).
-- One transaction, labelled ASSERTs, ROLLBACK, sentinel last.
--
--   A1  the migration applies twice; the three limits are forced over other
--       values, over is_active = false and over a missing row; the plan
--       feature text is rewritten idempotently and an admin-authored feature
--       that starts with the same words survives; the purge cron exists once
--   B   ai_image_access: admin, active pro, past_due business, cancelled,
--       expired, none, an unknown paid slug, and the winning-row rule for
--       overlapping subscriptions (period end, created_at, id, NULL end)
--   C   ai_image_window_state: counts, hourly before daily, retry time
--       (oldest row, and the K-th oldest when over the limit), literals when
--       no tier row exists, user override conversion/expiry, a switched-off
--       tier, other users and other endpoints never counted
--   D   admit_ai_image_request: trial 3 then exhausted (no log row), Pro
--       10/20, Business 20/60, Free 3/6 windows, admin never limited and
--       never charged, override honoured, switched-off tier = no windows but
--       the trial still holds, replay changes nothing, an enqueue failure
--       rolls everything back, bad arguments
--   E   settlement exactly once, and the job-end trigger: refund for an
--       undispatched failure/timeout/orphan, for a dispatched failure marked
--       definite; no refund for an interrupted or dispatched orphan, an
--       unmarked dispatched failure, a success, a video row, a job without an
--       admission; a second completion is a no-op
--   F   grants, RLS, search_path, get_my_ai_image_access (caller only),
--       the purge cron
--   G   the delete trigger and the own-account refund
--       (20261206120300): deleting an undispatched queued job refunds the
--       trial unit, deleting a dispatched running job settles without a
--       refund, an untagged job that succeeded on the user's own account
--       refunds, and a job tagged image_source = 'platform' does not
--
-- Cross-session behaviour (the advisory lock, 30 parallel admissions, the
-- same request id ten times, two users not blocking each other) is in
-- ai_image_admission_concurrency.sql: a single transaction cannot prove it.
-- ============================================================================
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

BEGIN;

-- ---------------------------------------------------------------------------
-- Helpers (temporary: they die with the session).
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.aia_user(p_n integer) RETURNS uuid
LANGUAGE sql IMMUTABLE AS $$ SELECT ('a1a10000-0000-4000-8000-' || lpad(p_n::text, 12, '0'))::uuid $$;

-- mode:plan:trial_remaining ('-' when not a trial), the whole classification in one string.
CREATE FUNCTION pg_temp.aia_mode(p_user uuid) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT a.mode || ':' || a.plan_slug || ':' || COALESCE(a.trial_remaining::text, '-')
    FROM public.ai_image_access(p_user) a $$;

CREATE FUNCTION pg_temp.aia_sub(
  p_user uuid, p_slug text, p_status text DEFAULT 'active',
  p_end timestamptz DEFAULT now() + interval '30 days',
  p_created timestamptz DEFAULT now(), p_id uuid DEFAULT gen_random_uuid()
) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.user_subscriptions (id, user_id, plan_id, status, current_period_end, created_at)
  SELECT p_id, p_user, sp.id, p_status, p_end, p_created FROM public.subscription_plans sp WHERE sp.slug = p_slug $$;

-- n api_logs rows for the user, one per listed age (now() is fixed inside a
-- transaction, so every age and every retry time below is exact).
CREATE FUNCTION pg_temp.aia_logs(p_user uuid, p_ages interval[], p_endpoint text DEFAULT 'generate-image') RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.api_logs (user_id, endpoint, method, status_code, ip_address, created_at)
  SELECT p_user, p_endpoint, 'POST', 200, '0.0.0.0', now() - a FROM unnest(p_ages) AS a $$;

CREATE FUNCTION pg_temp.aia_ages(p_n integer, p_start interval, p_step interval) RETURNS interval[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT array_agg(p_start - (i - 1) * p_step) FROM generate_series(1, p_n) AS i $$;

CREATE FUNCTION pg_temp.aia_admit(p_user uuid, p_req text, p_async boolean DEFAULT false,
                                  p_params jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.admit_ai_image_request(p_user, p_req, p_async, NULL, p_params, '[]'::jsonb) $$;

-- Runs p_n admissions with fresh request ids; returns {"outcome": count, ...}.
CREATE FUNCTION pg_temp.aia_run(p_user uuid, p_n integer, p_tag text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  i integer; o text; r jsonb := '{}'::jsonb;
BEGIN
  FOR i IN 1..p_n LOOP
    o := pg_temp.aia_admit(p_user, p_tag || '-' || lpad(i::text, 5, '0')) ->> 'outcome';
    r := jsonb_set(r, ARRAY[o], to_jsonb(COALESCE((r ->> o)::integer, 0) + 1));
  END LOOP;
  RETURN r;
END $$;

CREATE FUNCTION pg_temp.aia_job(p_user uuid, p_req text) RETURNS uuid
LANGUAGE sql AS $$
  SELECT (pg_temp.aia_admit(p_user, p_req, true, '{"prompt":"p"}'::jsonb) ->> 'job_id')::uuid $$;

CREATE FUNCTION pg_temp.aia_state(p_job uuid) RETURNS text
LANGUAGE sql STABLE AS $$ SELECT a.state FROM public.ai_image_admissions a WHERE a.job_id = p_job $$;

CREATE FUNCTION pg_temp.aia_used(p_user uuid) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT t.images_used FROM public.ai_image_trial_usage t WHERE t.user_id = p_user), 0) $$;

CREATE FUNCTION pg_temp.aia_log_count(p_user uuid) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer FROM public.api_logs l WHERE l.user_id = p_user AND l.endpoint = 'generate-image' $$;

-- ---------------------------------------------------------------------------
-- Fixtures. The schema-only baseline carries no plan rows, so the suite
-- supplies them. The unique key of user_subscriptions (one row per user,
-- 20261202120000) is dropped for this transaction only, to test the
-- winning-row rule that effective_user_quotas also encodes.
-- ---------------------------------------------------------------------------
INSERT INTO public.subscription_plans (name, slug, price_monthly, is_active, sort_order, features)
VALUES ('Free', 'free', 0, true, 1, '["Basic"]'::jsonb),
       ('Pro', 'pro', 19, true, 2, '["30 Accounts", "AI Image Generation", "Support"]'::jsonb),
       ('Business', 'business', 49, true, 3, '["AI Image Generation (50/hour, 250/day)", "Analytics"]'::jsonb),
       ('Agency', 'agency', 99, true, 4, '[]'::jsonb)
ON CONFLICT (slug) DO UPDATE SET features = EXCLUDED.features;

ALTER TABLE public.user_subscriptions DROP CONSTRAINT IF EXISTS user_subscriptions_user_id_key;

INSERT INTO auth.users (id, email)
SELECT pg_temp.aia_user(n), 'aia-user-' || n || '@example.invalid' FROM generate_series(1, 90) AS n;

-- ===========================================================================
-- A1  the migration applies twice and forces the limits
-- ===========================================================================
UPDATE public.tier_rate_limits
   SET max_requests_per_hour = 99, max_requests_per_day = 999, is_active = false
 WHERE endpoint = 'generate-image';
DELETE FROM public.tier_rate_limits WHERE endpoint = 'generate-image' AND plan_slug = 'business';
UPDATE public.subscription_plans SET features = '["Basic"]'::jsonb WHERE slug = 'free';
-- The Pro plan carries an admin-authored feature that starts with the same
-- words as the legacy label: it must survive the rewrite untouched.
UPDATE public.subscription_plans SET features = '["30 Accounts", "AI Image Generation", "AI Image Generation with brand presets", "Support"]'::jsonb WHERE slug = 'pro';
-- The Business plan carries a second quota label: the first one is replaced in
-- place and the further duplicate is dropped.
UPDATE public.subscription_plans SET features = '["AI Image Generation (50/hour, 250/day)", "AI Image Generation (30/hour, 40/day)", "Analytics"]'::jsonb WHERE slug = 'business';

\ir ../migrations/20261206120000_ai_image_plan_limits_free_trial.sql
\ir ../migrations/20261206120000_ai_image_plan_limits_free_trial.sql
-- The delete trigger and the own-account refund are applied on top of Migration
-- A: A re-creates settle_ai_image_admission_on_job_end, so the newer body has to
-- come after it. Twice, because every file in this directory is idempotent.
\ir ../migrations/20261206120300_ai_image_admission_job_delete.sql
\ir ../migrations/20261206120300_ai_image_admission_job_delete.sql

DO $a1$
BEGIN
  ASSERT (SELECT count(*) FROM public.tier_rate_limits WHERE endpoint = 'generate-image' AND plan_slug IN ('free', 'pro', 'business')) = 3,
    'A1: exactly one generate-image row per plan';
  ASSERT (SELECT max_requests_per_hour = 3 AND max_requests_per_day = 6 AND is_active
            FROM public.tier_rate_limits WHERE plan_slug = 'free' AND endpoint = 'generate-image'),
    'A1: free 3/6 and active over a switched-off row';
  ASSERT (SELECT max_requests_per_hour = 10 AND max_requests_per_day = 20 AND is_active
            FROM public.tier_rate_limits WHERE plan_slug = 'pro' AND endpoint = 'generate-image'),
    'A1: pro 10/20';
  ASSERT (SELECT max_requests_per_hour = 20 AND max_requests_per_day = 60 AND is_active
            FROM public.tier_rate_limits WHERE plan_slug = 'business' AND endpoint = 'generate-image'),
    'A1: business 20/60 over a missing row';
  ASSERT (SELECT features FROM public.subscription_plans WHERE slug = 'free')
         = '["Basic", "3 Free AI Images (one-time trial)"]'::jsonb, 'A1: free feature appended once';
  ASSERT (SELECT features FROM public.subscription_plans WHERE slug = 'pro')
         = '["30 Accounts", "AI Image Generation (10/hour, 20/day)", "AI Image Generation with brand presets", "Support"]'::jsonb,
    'A1: pro feature replaced in place, an admin-authored feature kept';
  ASSERT (SELECT features FROM public.subscription_plans WHERE slug = 'business')
         = '["AI Image Generation (20/hour, 60/day)", "Analytics"]'::jsonb,
    'A1: business feature replaced in place, a further duplicate dropped';
  ASSERT (SELECT features FROM public.subscription_plans WHERE slug = 'agency') = '[]'::jsonb,
    'A1: a plan outside free/pro/business is untouched';
  ASSERT public.ai_image_trial_limit() = 3, 'A1: the trial is 3 images';
END
$a1$;

-- ===========================================================================
-- B  ai_image_access
-- ===========================================================================
INSERT INTO public.user_roles (user_id, role) VALUES (pg_temp.aia_user(1), 'admin'), (pg_temp.aia_user(2), 'admin')
ON CONFLICT (user_id, role) DO NOTHING;
SELECT pg_temp.aia_sub(pg_temp.aia_user(2), 'pro');                                 -- admin who also pays
SELECT pg_temp.aia_sub(pg_temp.aia_user(3), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(4), 'business', 'past_due');
SELECT pg_temp.aia_sub(pg_temp.aia_user(5), 'pro', 'cancelled');
SELECT pg_temp.aia_sub(pg_temp.aia_user(6), 'business', 'expired');
SELECT pg_temp.aia_sub(pg_temp.aia_user(8), 'free');
SELECT pg_temp.aia_sub(pg_temp.aia_user(9), 'agency');
-- overlapping subscriptions
SELECT pg_temp.aia_sub(pg_temp.aia_user(10), 'pro',      'active', now() + interval '10 days');
SELECT pg_temp.aia_sub(pg_temp.aia_user(10), 'business', 'active', now() + interval '5 days');
SELECT pg_temp.aia_sub(pg_temp.aia_user(11), 'business', 'active', now() + interval '10 days');
SELECT pg_temp.aia_sub(pg_temp.aia_user(11), 'free',     'active', now() + interval '20 days');
SELECT pg_temp.aia_sub(pg_temp.aia_user(12), 'pro',      'active', now() + interval '10 days', now() - interval '2 days');
SELECT pg_temp.aia_sub(pg_temp.aia_user(12), 'business', 'active', now() + interval '10 days', now() - interval '1 day');
SELECT pg_temp.aia_sub(pg_temp.aia_user(13), 'pro',      'active', now() + interval '10 days', now(), 'f0000000-0000-4000-8000-000000000001');
SELECT pg_temp.aia_sub(pg_temp.aia_user(13), 'business', 'active', now() + interval '10 days', now(), 'f0000000-0000-4000-8000-000000000002');
SELECT pg_temp.aia_sub(pg_temp.aia_user(14), 'pro',      'active', NULL);
SELECT pg_temp.aia_sub(pg_temp.aia_user(14), 'business', 'active', now() + interval '1 day');
INSERT INTO public.ai_image_trial_usage (user_id, images_used)
VALUES (pg_temp.aia_user(20), 2), (pg_temp.aia_user(21), 3);

DO $b$
DECLARE
  r record;
BEGIN
  SELECT * INTO r FROM public.ai_image_access(pg_temp.aia_user(1));
  ASSERT r.mode = 'admin' AND r.plan_slug = 'admin' AND r.trial_limit IS NULL AND r.trial_used IS NULL
         AND r.trial_remaining IS NULL, format('B1 admin: %s', r);
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(2)) = 'admin:admin:-', 'B2 an admin who also pays is still admin';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(3)) = 'paid:pro:-', 'B3 active pro';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(4)) = 'paid:business:-', 'B4 past_due business stays paid';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(5)) = 'trial:free:3', 'B5 a cancelled subscription is the trial';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(6)) = 'trial:free:3', 'B6 an expired subscription is the trial';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(7)) = 'trial:free:3', 'B7 no subscription is the trial';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(8)) = 'trial:free:3', 'B8 an active free plan is the trial';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(9)) = 'trial:free:3', 'B9 only pro and business are paid';
  SELECT * INTO r FROM public.ai_image_access(pg_temp.aia_user(7));
  ASSERT r.trial_limit = 3 AND r.trial_used = 0 AND r.trial_remaining = 3, format('B7 trial numbers: %s', r);
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(20)) = 'trial:free:1', 'B20 two used, one left';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(21)) = 'trial:free:0', 'B21 three used, none left';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(10)) = 'paid:pro:-', 'B10 the later period end wins (pro)';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(11)) = 'trial:free:3',
    'B11 a newer Free row outvotes an older Pro row: the winner is chosen first, classified second';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(12)) = 'paid:business:-', 'B12 equal end: the later created_at wins';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(13)) = 'paid:business:-', 'B13 equal end and created_at: the larger id wins';
  ASSERT pg_temp.aia_mode(pg_temp.aia_user(14)) = 'paid:business:-', 'B14 a NULL period end sorts last';
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_image_access(NULL)), 'B15 a NULL user has no access row';
END
$b$;

-- ===========================================================================
-- C  ai_image_window_state
-- ===========================================================================
SELECT pg_temp.aia_sub(pg_temp.aia_user(30), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(31), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(32), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(33), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(34), 'pro');
-- 30: ten rows, oldest 50 minutes ago (retry = 10 minutes exactly)
SELECT pg_temp.aia_logs(pg_temp.aia_user(30), pg_temp.aia_ages(10, interval '50 minutes', interval '1 minute'));
-- 31: twenty rows, all older than an hour, oldest 23 hours ago (retry = 1 hour exactly)
SELECT pg_temp.aia_logs(pg_temp.aia_user(31), pg_temp.aia_ages(20, interval '23 hours', interval '1 hour' / 20));
-- 32: twelve rows in the last hour while the limit is ten (the third oldest decides)
SELECT pg_temp.aia_logs(pg_temp.aia_user(32), pg_temp.aia_ages(12, interval '55 minutes', interval '1 minute'));
-- 33: both windows full: the hourly reason wins
SELECT pg_temp.aia_logs(pg_temp.aia_user(33), pg_temp.aia_ages(20, interval '30 minutes', interval '10 seconds'));
-- 34: rows that must NOT count
SELECT pg_temp.aia_logs(pg_temp.aia_user(34), pg_temp.aia_ages(15, interval '30 minutes', interval '1 minute'), 'generate-caption');
SELECT pg_temp.aia_logs(pg_temp.aia_user(35), pg_temp.aia_ages(15, interval '30 minutes', interval '1 minute'));

DO $c$
DECLARE
  w record;
BEGIN
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.enforced AND w.limit_hour = 10 AND w.limit_day = 20 AND w.used_hour = 0 AND w.used_day = 0
         AND w.block_reason IS NULL AND w.retry_after_seconds IS NULL,
    format('C1 empty windows, other endpoints and other users never count: %s', w);

  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(30), 'pro');
  ASSERT w.used_hour = 10 AND w.used_day = 10 AND w.block_reason = 'hourly' AND w.retry_after_seconds = 600,
    format('C2 hourly block, retry = oldest row + 1h - now: %s', w);

  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(31), 'pro');
  ASSERT w.used_hour = 0 AND w.used_day = 20 AND w.block_reason = 'daily' AND w.retry_after_seconds = 3600,
    format('C3 daily block, retry = oldest row + 24h - now: %s', w);

  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(32), 'pro');
  ASSERT w.used_hour = 12 AND w.block_reason = 'hourly' AND w.retry_after_seconds = 420,
    format('C4 over the limit: the K-th oldest row (3rd) frees a slot, 53 min old -> 7 min: %s', w);

  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(33), 'pro');
  ASSERT w.used_hour = 20 AND w.used_day = 20 AND w.block_reason = 'hourly', format('C5 hourly is judged before daily: %s', w);

  -- C6 literals when the tier row is missing
  DELETE FROM public.tier_rate_limits WHERE endpoint = 'generate-image';
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.enforced AND w.limit_hour = 10 AND w.limit_day = 20, format('C6 pro literal 10/20: %s', w);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'business');
  ASSERT w.enforced AND w.limit_hour = 20 AND w.limit_day = 60, format('C6 business literal 20/60: %s', w);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'free');
  ASSERT w.enforced AND w.limit_hour = 3 AND w.limit_day = 6, format('C6 free literal 3/6: %s', w);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'unknown-plan');
  ASSERT w.enforced AND w.limit_hour = 3 AND w.limit_day = 6, format('C6 an unknown plan gets the free literal: %s', w);
  INSERT INTO public.tier_rate_limits (plan_slug, endpoint, max_requests_per_hour, max_requests_per_day, is_active)
  VALUES ('free', 'generate-image', 3, 6, true), ('pro', 'generate-image', 10, 20, true),
         ('business', 'generate-image', 20, 60, true);

  -- C7 a user override: hourly shape, daily shape, expired, and it wins over a switched-off tier
  INSERT INTO public.user_rate_limits (user_id, endpoint, max_requests, window_minutes)
  VALUES (pg_temp.aia_user(34), 'generate-image', 5, 60);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.enforced AND w.limit_hour = 5 AND w.limit_day = 120, format('C7 override of 5 per hour -> 5/120: %s', w);
  UPDATE public.user_rate_limits SET max_requests = 48, window_minutes = 1440 WHERE user_id = pg_temp.aia_user(34);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.limit_hour = 2 AND w.limit_day = 48, format('C7 override of 48 per day -> ceil(48/24)=2 / 48: %s', w);
  UPDATE public.user_rate_limits SET expires_at = now() - interval '1 second' WHERE user_id = pg_temp.aia_user(34);
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.limit_hour = 10 AND w.limit_day = 20, format('C7 an expired override is ignored: %s', w);
  UPDATE public.user_rate_limits SET expires_at = now() + interval '1 day' WHERE user_id = pg_temp.aia_user(34);
  UPDATE public.tier_rate_limits SET is_active = false WHERE plan_slug = 'pro' AND endpoint = 'generate-image';
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(34), 'pro');
  ASSERT w.enforced AND w.limit_hour = 2, format('C7 a live override enforces even when the tier row is off: %s', w);
  DELETE FROM public.user_rate_limits WHERE user_id = pg_temp.aia_user(34);

  -- C8 a switched-off tier row: no windows, no block reason, whatever the count
  SELECT * INTO w FROM public.ai_image_window_state(pg_temp.aia_user(30), 'pro');
  ASSERT NOT w.enforced AND w.block_reason IS NULL AND w.retry_after_seconds IS NULL AND w.used_hour = 10,
    format('C8 not enforced: %s', w);
  UPDATE public.tier_rate_limits SET is_active = true WHERE plan_slug = 'pro' AND endpoint = 'generate-image';
END
$c$;

-- ===========================================================================
-- D  admit_ai_image_request
-- ===========================================================================
SELECT pg_temp.aia_sub(pg_temp.aia_user(40), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(41), 'business');
SELECT pg_temp.aia_sub(pg_temp.aia_user(42), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(43), 'pro');
SELECT pg_temp.aia_sub(pg_temp.aia_user(45), 'pro');
INSERT INTO public.user_roles (user_id, role) VALUES (pg_temp.aia_user(44), 'admin') ON CONFLICT (user_id, role) DO NOTHING;

DO $d$
DECLARE
  r jsonb;
  i integer;
  ok integer;
BEGIN
  -- D1 trial: 3 admitted with the counter walking down, the 4th is exhausted and leaves no trace
  r := pg_temp.aia_admit(pg_temp.aia_user(50), 'trial-req-0001');
  ASSERT r ->> 'outcome' = 'admitted' AND r ->> 'access_mode' = 'trial' AND r ->> 'plan_slug' = 'free'
         AND (r #>> '{trial,used}')::int = 1 AND (r #>> '{trial,remaining}')::int = 2 AND (r #>> '{trial,limit}')::int = 3,
    format('D1 first trial image: %s', r);
  ASSERT (r ->> 'limit_hour')::int = 3 AND (r ->> 'limit_day')::int = 6 AND (r ->> 'remaining_hour')::int = 2
         AND (r ->> 'remaining_day')::int = 5, format('D1 free windows 3/6 reported: %s', r);
  ASSERT (r ->> 'job_id') IS NULL, 'D1 a sync admission has no job';
  r := pg_temp.aia_admit(pg_temp.aia_user(50), 'trial-req-0002');
  ASSERT (r #>> '{trial,remaining}')::int = 1, format('D1 second: %s', r);
  r := pg_temp.aia_admit(pg_temp.aia_user(50), 'trial-req-0003');
  ASSERT (r #>> '{trial,remaining}')::int = 0, format('D1 third: %s', r);
  r := pg_temp.aia_admit(pg_temp.aia_user(50), 'trial-req-0004');
  ASSERT r ->> 'outcome' = 'trial_exhausted' AND (r ->> 'trial_limit')::int = 3 AND (r ->> 'trial_used')::int = 3,
    format('D1 the 4th is trial_exhausted, not rate_limited: %s', r);
  ASSERT pg_temp.aia_log_count(pg_temp.aia_user(50)) = 3 AND pg_temp.aia_used(pg_temp.aia_user(50)) = 3
         AND (SELECT count(*) FROM public.ai_image_admissions WHERE user_id = pg_temp.aia_user(50)) = 3,
    'D1 the exhausted call wrote no log row, no trial unit and no admission';

  -- D2 Pro 10/hour then 20/day
  ASSERT pg_temp.aia_run(pg_temp.aia_user(40), 11, 'pro-h') = '{"admitted": 10, "rate_limited": 1}'::jsonb, 'D2 pro hourly cap is 10';
  r := pg_temp.aia_admit(pg_temp.aia_user(40), 'pro-h-extra-1');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'hourly' AND (r ->> 'limit_hour')::int = 10
         AND (r ->> 'limit_day')::int = 20 AND (r ->> 'remaining_hour')::int = 0 AND (r ->> 'remaining_day')::int = 10
         AND (r ->> 'retry_after_seconds')::int BETWEEN 1 AND 3600, format('D2 hourly refusal body: %s', r);
  ASSERT pg_temp.aia_log_count(pg_temp.aia_user(40)) = 10, 'D2 refused calls add no log row';
  UPDATE public.api_logs SET created_at = created_at - interval '2 hours' WHERE user_id = pg_temp.aia_user(40);
  ASSERT pg_temp.aia_run(pg_temp.aia_user(40), 11, 'pro-d') = '{"admitted": 10, "rate_limited": 1}'::jsonb, 'D2 pro daily cap is 20';
  UPDATE public.api_logs SET created_at = created_at - interval '2 hours' WHERE user_id = pg_temp.aia_user(40);
  r := pg_temp.aia_admit(pg_temp.aia_user(40), 'pro-d-extra-1');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'daily' AND (r ->> 'retry_after_seconds')::int BETWEEN 1 AND 86400,
    format('D2 daily refusal: %s', r);
  ASSERT pg_temp.aia_used(pg_temp.aia_user(40)) = 0, 'D2 a paid user never touches the trial counter';

  -- D3 Business 20/hour then 60/day (each batch is pushed out of the hour window, not out of the day)
  ASSERT pg_temp.aia_run(pg_temp.aia_user(41), 21, 'biz-h') = '{"admitted": 20, "rate_limited": 1}'::jsonb, 'D3 business hourly cap is 20';
  UPDATE public.api_logs SET created_at = created_at - interval '2 hours' WHERE user_id = pg_temp.aia_user(41);
  ASSERT pg_temp.aia_run(pg_temp.aia_user(41), 21, 'biz-d1') = '{"admitted": 20, "rate_limited": 1}'::jsonb, 'D3 second batch of 20';
  UPDATE public.api_logs SET created_at = created_at - interval '2 hours' WHERE user_id = pg_temp.aia_user(41);
  ASSERT pg_temp.aia_run(pg_temp.aia_user(41), 21, 'biz-d2') = '{"admitted": 20, "rate_limited": 1}'::jsonb, 'D3 third batch of 20';
  r := pg_temp.aia_admit(pg_temp.aia_user(41), 'biz-d-extra-1');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'hourly', format('D3 hourly is judged first: %s', r);
  UPDATE public.api_logs SET created_at = created_at - interval '2 hours' WHERE user_id = pg_temp.aia_user(41);
  r := pg_temp.aia_admit(pg_temp.aia_user(41), 'biz-d-extra-2');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'daily' AND (r ->> 'limit_day')::int = 60,
    format('D3 business daily cap is 60: %s', r);

  -- D4 an admin: 100 admissions, no window, no trial row, no limits in the body
  ASSERT pg_temp.aia_run(pg_temp.aia_user(44), 100, 'adm') = '{"admitted": 100}'::jsonb, 'D4 an admin is never limited';
  r := pg_temp.aia_admit(pg_temp.aia_user(44), 'adm-extra-1');
  ASSERT r ->> 'outcome' = 'admitted' AND r ->> 'access_mode' = 'admin' AND r ->> 'plan_slug' = 'admin'
         AND (r -> 'limit_hour') = 'null'::jsonb AND (r -> 'remaining_hour') = 'null'::jsonb AND (r -> 'trial') = 'null'::jsonb,
    format('D4 admin body: %s', r);
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_image_trial_usage WHERE user_id = pg_temp.aia_user(44)), 'D4 an admin is never charged the trial';

  -- D5 a per-user override is honoured: 2 per hour
  INSERT INTO public.user_rate_limits (user_id, endpoint, max_requests, window_minutes)
  VALUES (pg_temp.aia_user(42), 'generate-image', 2, 60);
  ASSERT pg_temp.aia_run(pg_temp.aia_user(42), 3, 'ovr') = '{"admitted": 2, "rate_limited": 1}'::jsonb, 'D5 override 2/hour';

  -- D6 a switched-off tier row: no windows for a paid plan, the trial still holds
  UPDATE public.tier_rate_limits SET is_active = false WHERE plan_slug IN ('pro', 'free') AND endpoint = 'generate-image';
  ASSERT pg_temp.aia_run(pg_temp.aia_user(43), 25, 'off') = '{"admitted": 25}'::jsonb, 'D6 pro windows off';
  r := pg_temp.aia_admit(pg_temp.aia_user(43), 'off-extra-1');
  ASSERT (r -> 'limit_hour') = 'null'::jsonb, format('D6 a switched-off tier reports no window: %s', r);
  ASSERT pg_temp.aia_run(pg_temp.aia_user(51), 5, 'offtrial') = '{"admitted": 3, "trial_exhausted": 2}'::jsonb,
    'D6 the lifetime trial holds when the free tier row is off';
  UPDATE public.tier_rate_limits SET is_active = true WHERE plan_slug IN ('pro', 'free') AND endpoint = 'generate-image';

  -- D7 free hourly window stops a trial user inside the trial: 3 attempts logged at 1 minute old
  --    leave the trial untouched but the hour full -> rate_limited, not trial_exhausted
  PERFORM pg_temp.aia_logs(pg_temp.aia_user(52), pg_temp.aia_ages(3, interval '30 minutes', interval '1 minute'));
  r := pg_temp.aia_admit(pg_temp.aia_user(52), 'free-win-0001');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'hourly' AND (r ->> 'limit_hour')::int = 3,
    format('D7 free hourly window: %s', r);
  ASSERT pg_temp.aia_used(pg_temp.aia_user(52)) = 0, 'D7 a refused call charges no trial unit';
  PERFORM pg_temp.aia_logs(pg_temp.aia_user(53), pg_temp.aia_ages(6, interval '5 hours', interval '1 minute'));
  r := pg_temp.aia_admit(pg_temp.aia_user(53), 'free-win-0002');
  ASSERT r ->> 'outcome' = 'rate_limited' AND r ->> 'block_reason' = 'daily' AND (r ->> 'limit_day')::int = 6,
    format('D7 free daily window: %s', r);

  -- D8 replay: same user, same request id -> same job, nothing new written
  r := pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0001', true, '{"prompt":"hello"}');
  ASSERT r ->> 'outcome' = 'admitted' AND (r ->> 'job_id') IS NOT NULL, format('D8 first async admission: %s', r);
  DECLARE
    v_job uuid := (r ->> 'job_id')::uuid;
    v_logs integer := pg_temp.aia_log_count(pg_temp.aia_user(54));
    v_jobs integer := (SELECT count(*) FROM public.ai_generation_jobs WHERE user_id = pg_temp.aia_user(54));
    r2 jsonb;
  BEGIN
    r2 := pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0001', true, '{"prompt":"hello"}');
    ASSERT r2 ->> 'outcome' = 'replayed' AND (r2 ->> 'job_id')::uuid = v_job AND r2 ->> 'access_mode' = 'trial'
           AND r2 ->> 'state' = 'reserved', format('D8 replay returns the same job: %s', r2);
    ASSERT pg_temp.aia_log_count(pg_temp.aia_user(54)) = v_logs AND pg_temp.aia_used(pg_temp.aia_user(54)) = 1
           AND (SELECT count(*) FROM public.ai_generation_jobs WHERE user_id = pg_temp.aia_user(54)) = v_jobs
           AND (SELECT count(*) FROM public.ai_image_admissions WHERE user_id = pg_temp.aia_user(54)) = 1,
      'D8 a replay adds no log row, no trial unit, no job and no admission';
    -- a replay is answered even when the user would now be refused (trial used up)
    PERFORM pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0002');
    PERFORM pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0003');
    ASSERT pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0004') ->> 'outcome' = 'trial_exhausted', 'D8 trial now used up';
    ASSERT pg_temp.aia_admit(pg_temp.aia_user(54), 'replay-req-0001', true, '{"prompt":"hello"}') ->> 'outcome' = 'replayed',
      'D8 the replay check comes before the trial gate';
  END;
  -- the same request id for another user is a different request
  ASSERT pg_temp.aia_admit(pg_temp.aia_user(55), 'replay-req-0001') ->> 'outcome' = 'admitted', 'D8 request ids are per user';

  -- D9 the async job: queued, worker marker, payload, the model and params passed through
  r := public.admit_ai_image_request(pg_temp.aia_user(56), 'async-req-0001', true, 'gemini-x',
         '{"prompt":"a cat","image_source":"platform"}'::jsonb,
         '[{"url":"data:image/png;base64,AAAA","type":"style","priority":1}]'::jsonb);
  ASSERT (SELECT j.status = 'queued' AND j.modality = 'image' AND j.model_id = 'gemini-x' AND j.params ->> 'worker' = 'true'
                 AND j.params ->> 'prompt' = 'a cat' AND j.params ->> 'image_source' = 'platform'
            FROM public.ai_generation_jobs j WHERE j.id = (r ->> 'job_id')::uuid), 'D9 the job is queued with the marker and the params';
  ASSERT EXISTS (SELECT 1 FROM public.ai_image_job_payloads p
                  WHERE p.job_id = (r ->> 'job_id')::uuid AND jsonb_array_length(p.reference_images) = 1), 'D9 the payload carries the references';
  ASSERT (SELECT a.job_id = (r ->> 'job_id')::uuid AND a.trial_charged AND a.state = 'reserved' AND a.access_mode = 'trial'
            FROM public.ai_image_admissions a WHERE a.user_id = pg_temp.aia_user(56) AND a.request_id = 'async-req-0001'),
    'D9 the ledger row points at the job';

  -- D10 an admission whose enqueue fails rolls back the log row, the trial unit and the ledger row
  ALTER TABLE public.ai_generation_jobs ADD CONSTRAINT aia_block_enqueue CHECK (false) NOT VALID;
  BEGIN
    PERFORM pg_temp.aia_admit(pg_temp.aia_user(57), 'boom-req-0001', true, '{"prompt":"x"}');
    RAISE EXCEPTION 'D10 the admission must have failed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  ALTER TABLE public.ai_generation_jobs DROP CONSTRAINT aia_block_enqueue;
  ASSERT pg_temp.aia_log_count(pg_temp.aia_user(57)) = 0 AND pg_temp.aia_used(pg_temp.aia_user(57)) = 0
         AND NOT EXISTS (SELECT 1 FROM public.ai_image_trial_usage WHERE user_id = pg_temp.aia_user(57))
         AND NOT EXISTS (SELECT 1 FROM public.ai_image_admissions WHERE user_id = pg_temp.aia_user(57)),
    'D10 a failed enqueue leaves no log row, no trial row and no admission';
  ASSERT pg_temp.aia_admit(pg_temp.aia_user(57), 'boom-req-0001') ->> 'outcome' = 'admitted', 'D10 the same request id is usable afterwards';

  -- D11 bad arguments fail loudly (the handler turns the error into a fail-closed 503)
  ok := 0;
  FOR i IN 1..5 LOOP
    BEGIN
      IF i = 1 THEN PERFORM public.admit_ai_image_request(NULL, 'bad-args-0001', false, NULL, NULL, NULL); END IF;
      IF i = 2 THEN PERFORM public.admit_ai_image_request(pg_temp.aia_user(58), NULL, false, NULL, NULL, NULL); END IF;
      IF i = 3 THEN PERFORM public.admit_ai_image_request(pg_temp.aia_user(58), 'short-7', false, NULL, NULL, NULL); END IF;
      IF i = 4 THEN PERFORM public.admit_ai_image_request(pg_temp.aia_user(58), repeat('x', 101), false, NULL, NULL, NULL); END IF;
      IF i = 5 THEN PERFORM public.admit_ai_image_request(pg_temp.aia_user(58), 'bad-args-0005', true, NULL, '[]'::jsonb, NULL); END IF;
    EXCEPTION WHEN invalid_parameter_value THEN
      ok := ok + 1;
    END;
  END LOOP;
  ASSERT ok = 5, format('D11 all five bad-argument calls must raise 22023, got %s', ok);
  ASSERT pg_temp.aia_log_count(pg_temp.aia_user(58)) = 0, 'D11 bad arguments write nothing';
END
$d$;

-- ===========================================================================
-- E  settlement and the job-end trigger
-- ===========================================================================
DO $e$
DECLARE
  j uuid;
  tok uuid;
  ok boolean;
  adm uuid;
BEGIN
  -- E1 an undispatched failure refunds the trial unit
  j := pg_temp.aia_job(pg_temp.aia_user(60), 'settle-req-0001');
  ASSERT pg_temp.aia_used(pg_temp.aia_user(60)) = 1 AND pg_temp.aia_state(j) = 'reserved', 'E1 charged and reserved';
  UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = j;
  ASSERT pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(60)) = 0
         AND (SELECT settled_at IS NOT NULL FROM public.ai_image_admissions WHERE job_id = j), 'E1 refunded once';

  -- E2 a second completion is a no-op (the row is no longer reserved)
  UPDATE public.ai_generation_jobs SET status = 'running' WHERE id = j;
  UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = j;
  ASSERT pg_temp.aia_used(pg_temp.aia_user(60)) = 0 AND pg_temp.aia_state(j) = 'refunded', 'E2 never refunded twice';

  -- E3 queue timeout through the real sweep refunds
  j := pg_temp.aia_job(pg_temp.aia_user(61), 'settle-req-0002');
  UPDATE public.ai_generation_jobs SET created_at = now() - interval '6 minutes' WHERE id = j;
  PERFORM public.sweep_ai_image_jobs();
  ASSERT (SELECT status = 'timeout' AND params ->> 'error_code' = 'ai_queue_timeout' FROM public.ai_generation_jobs WHERE id = j), 'E3 swept';
  ASSERT pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(61)) = 0, 'E3 ai_queue_timeout refunds';

  -- E4 attempts exhausted, never dispatched: refund
  j := pg_temp.aia_job(pg_temp.aia_user(62), 'settle-req-0003');
  UPDATE public.ai_generation_jobs SET status = 'running', claimed_at = now() - interval '4 minutes', attempts = 3,
         claim_token = gen_random_uuid() WHERE id = j;
  PERFORM public.sweep_ai_image_jobs();
  ASSERT (SELECT params ->> 'error_code' = 'ai_attempts_exhausted' FROM public.ai_generation_jobs WHERE id = j), 'E4 swept';
  ASSERT pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(62)) = 0, 'E4 ai_attempts_exhausted refunds';

  -- E5 interrupted after dispatch: the outcome is unknown, no refund
  j := pg_temp.aia_job(pg_temp.aia_user(63), 'settle-req-0004');
  UPDATE public.ai_generation_jobs SET status = 'running', claimed_at = now() - interval '4 minutes', attempts = 1,
         dispatched_at = now() - interval '4 minutes', claim_token = gen_random_uuid() WHERE id = j;
  PERFORM public.sweep_ai_image_jobs();
  ASSERT (SELECT params ->> 'error_code' = 'ai_interrupted' FROM public.ai_generation_jobs WHERE id = j), 'E5 swept';
  ASSERT pg_temp.aia_state(j) = 'settled' AND pg_temp.aia_used(pg_temp.aia_user(63)) = 1, 'E5 ai_interrupted keeps the charge';

  -- E6 payload orphan, never dispatched: refund; dispatched: no refund
  j := pg_temp.aia_job(pg_temp.aia_user(64), 'settle-req-0005');
  DELETE FROM public.ai_image_job_payloads WHERE job_id = j;
  PERFORM public.sweep_ai_image_jobs();
  ASSERT (SELECT params ->> 'error_code' = 'ai_payload_missing' FROM public.ai_generation_jobs WHERE id = j), 'E6 swept';
  ASSERT pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(64)) = 0, 'E6 an undispatched orphan refunds';
  j := pg_temp.aia_job(pg_temp.aia_user(65), 'settle-req-0006');
  UPDATE public.ai_generation_jobs SET status = 'running', claimed_at = now(), attempts = 1, dispatched_at = now(),
         claim_token = gen_random_uuid() WHERE id = j;
  DELETE FROM public.ai_image_job_payloads WHERE job_id = j;
  PERFORM public.sweep_ai_image_jobs();
  ASSERT (SELECT params ->> 'error_code' = 'ai_payload_missing' FROM public.ai_generation_jobs WHERE id = j), 'E6 dispatched orphan swept';
  ASSERT pg_temp.aia_state(j) = 'settled' AND pg_temp.aia_used(pg_temp.aia_user(65)) = 1, 'E6 a dispatched orphan keeps the charge';

  -- E7 the worker's own completion: definite failure refunds, an unmarked dispatched failure does not
  j := pg_temp.aia_job(pg_temp.aia_user(66), 'settle-req-0007');
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1, dispatched_at = now() WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'failed', NULL, NULL, 'provider refused', 'google', 'm', 'platform',
                                     '{"failure_class":"definite"}'::jsonb);
  ASSERT ok AND pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(66)) = 0,
    'E7 a dispatched failure marked definite refunds';
  j := pg_temp.aia_job(pg_temp.aia_user(67), 'settle-req-0008');
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1, dispatched_at = now() WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'failed', NULL, NULL, 'threw', 'google', 'm', 'platform', '{}'::jsonb);
  ASSERT ok AND pg_temp.aia_state(j) = 'settled' AND pg_temp.aia_used(pg_temp.aia_user(67)) = 1,
    'E7 a dispatched failure with no marker keeps the charge';
  j := pg_temp.aia_job(pg_temp.aia_user(68), 'settle-req-0009');
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1, dispatched_at = now() WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'succeeded', 'https://x.invalid/i.png', NULL, NULL, 'google', 'm', 'platform',
                                     '{"failure_class":"definite"}'::jsonb);
  ASSERT ok AND pg_temp.aia_state(j) = 'settled' AND pg_temp.aia_used(pg_temp.aia_user(68)) = 1,
    'E7 a success is settled, never refunded, even with a stray marker';
  j := pg_temp.aia_job(pg_temp.aia_user(69), 'settle-req-0010');
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1 WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'failed', NULL, NULL, 'refused before dispatch', NULL, NULL, 'platform', '{}'::jsonb);
  ASSERT ok AND pg_temp.aia_state(j) = 'refunded' AND pg_temp.aia_used(pg_temp.aia_user(69)) = 0,
    'E7 a failure before any dispatch refunds';

  -- E8 a paid admission is settled, never "refunded": there is no trial unit to return
  j := pg_temp.aia_job(pg_temp.aia_user(3), 'settle-req-0011');
  UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = j;
  ASSERT pg_temp.aia_state(j) = 'settled' AND pg_temp.aia_used(pg_temp.aia_user(3)) = 0, 'E8 paid failure: settled, no trial row touched';

  -- E9 a video row and a job without an admission are left alone
  INSERT INTO public.ai_generation_jobs (id, user_id, provider, model_id, modality, credential_source, status, params)
  VALUES ('a1a10000-0000-4000-9000-000000000001', pg_temp.aia_user(70), 'higgsfield', 'v', 'video', 'platform', 'queued', '{}');
  INSERT INTO public.ai_image_admissions (user_id, request_id, access_mode, plan_slug, trial_charged, job_id)
  VALUES (pg_temp.aia_user(70), 'video-req-0001', 'trial', 'free', true, 'a1a10000-0000-4000-9000-000000000001');
  UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = 'a1a10000-0000-4000-9000-000000000001';
  ASSERT pg_temp.aia_state('a1a10000-0000-4000-9000-000000000001') = 'reserved', 'E9 a video job never settles an image admission';
  INSERT INTO public.ai_generation_jobs (id, user_id, provider, model_id, modality, credential_source, status, params)
  VALUES ('a1a10000-0000-4000-9000-000000000002', pg_temp.aia_user(70), 'postora', 'auto', 'image', 'platform', 'queued', '{}');
  UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = 'a1a10000-0000-4000-9000-000000000002';
  ASSERT (SELECT status FROM public.ai_generation_jobs WHERE id = 'a1a10000-0000-4000-9000-000000000002') = 'failed',
    'E9 a job with no admission completes normally';

  -- E10 settle_ai_image_admission directly: exactly once, refund only a real trial charge, never below zero
  adm := (pg_temp.aia_admit(pg_temp.aia_user(71), 'direct-req-0001') ->> 'admission_id')::uuid;
  ASSERT pg_temp.aia_used(pg_temp.aia_user(71)) = 1, 'E10 charged';
  ok := public.settle_ai_image_admission(adm, true);
  ASSERT ok, 'E10 first settlement';
  ASSERT pg_temp.aia_used(pg_temp.aia_user(71)) = 0, 'E10 refunded';
  ok := public.settle_ai_image_admission(adm, true);
  ASSERT NOT ok AND NOT public.settle_ai_image_admission(adm, false), 'E10 a settled admission cannot be settled again';
  ASSERT public.settle_ai_image_admission(gen_random_uuid(), true) IS FALSE, 'E10 an unknown admission settles nothing';
  ASSERT pg_temp.aia_used(pg_temp.aia_user(71)) = 0, 'E10 no double refund';
  adm := (pg_temp.aia_admit(pg_temp.aia_user(72), 'direct-req-0002') ->> 'admission_id')::uuid;
  ok := public.settle_ai_image_admission(adm, false);
  ASSERT ok AND pg_temp.aia_used(pg_temp.aia_user(72)) = 1
         AND (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'settled', 'E10 settle without refund keeps the unit';
  adm := (pg_temp.aia_admit(pg_temp.aia_user(45), 'direct-req-0003') ->> 'admission_id')::uuid;
  ok := public.settle_ai_image_admission(adm, true);
  ASSERT ok AND (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'settled', 'E10 a paid refund request settles, not refunds';
  adm := (pg_temp.aia_admit(pg_temp.aia_user(73), 'direct-req-0005') ->> 'admission_id')::uuid;
  UPDATE public.ai_image_trial_usage SET images_used = 0 WHERE user_id = pg_temp.aia_user(73);
  ok := public.settle_ai_image_admission(adm, true);
  ASSERT ok AND pg_temp.aia_used(pg_temp.aia_user(73)) = 0, 'E10 the counter never goes below zero';

  -- E11 after a refund the unit is usable again: 3 admitted, 1 refunded, a 4th request fits
  PERFORM pg_temp.aia_admit(pg_temp.aia_user(74), 'again-req-0001');
  PERFORM pg_temp.aia_admit(pg_temp.aia_user(74), 'again-req-0002');
  adm := (pg_temp.aia_admit(pg_temp.aia_user(74), 'again-req-0003') ->> 'admission_id')::uuid;
  ASSERT pg_temp.aia_admit(pg_temp.aia_user(74), 'again-req-0004') ->> 'outcome' = 'trial_exhausted', 'E11 exhausted before the refund';
  PERFORM public.settle_ai_image_admission(adm, true);
  ASSERT pg_temp.aia_used(pg_temp.aia_user(74)) = 2 AND pg_temp.aia_mode(pg_temp.aia_user(74)) = 'trial:free:1', 'E11 the refunded unit is back';
END
$e$;

-- ===========================================================================
-- F  grants, RLS, search_path, the browser function, the cron
-- ===========================================================================
DO $f$
DECLARE
  fn text;
BEGIN
  -- F1 tables: RLS on, an explicit deny policy, no browser grant at all
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_image_trial_usage'::regclass), 'F1 trial usage RLS';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_image_admissions'::regclass), 'F1 admissions RLS';
  ASSERT (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_image_trial_usage') = 1
     AND (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_image_admissions') = 1,
    'F1 one explicit deny policy per table';
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                      AND tablename IN ('ai_image_trial_usage', 'ai_image_admissions')
                      AND (qual <> 'false' OR with_check <> 'false' OR NOT (roles @> ARRAY['anon', 'authenticated']::name[]))),
    'F1 the policies deny anon and authenticated';
  ASSERT NOT has_table_privilege('anon', 'public.ai_image_trial_usage', 'SELECT,INSERT,UPDATE,DELETE')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_trial_usage', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_trial_usage', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_trial_usage', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_trial_usage', 'DELETE'),
    'F1 trial usage: no client privilege';
  ASSERT NOT has_table_privilege('anon', 'public.ai_image_admissions', 'SELECT,INSERT,UPDATE,DELETE')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_admissions', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_admissions', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_admissions', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_admissions', 'DELETE'),
    'F1 admissions: no client privilege';
  ASSERT has_table_privilege('service_role', 'public.ai_image_trial_usage', 'SELECT')
     AND has_table_privilege('service_role', 'public.ai_image_admissions', 'SELECT'), 'F1 service_role keeps access';

  -- F2 the service functions: service_role only
  FOREACH fn IN ARRAY ARRAY[
    'public.ai_image_trial_limit()', 'public.ai_image_access(uuid)', 'public.ai_image_window_state(uuid, text)',
    'public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb)',
    'public.settle_ai_image_admission(uuid, boolean)'] LOOP
    ASSERT has_function_privilege('service_role', fn, 'EXECUTE'), format('F2 %s: service_role', fn);
    ASSERT NOT has_function_privilege('authenticated', fn, 'EXECUTE'), format('F2 %s: authenticated denied', fn);
    ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE'), format('F2 %s: anon denied', fn);
  END LOOP;
  ASSERT NOT has_function_privilege('service_role', 'public.settle_ai_image_admission_on_job_end()', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.settle_ai_image_admission_on_job_end()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.settle_ai_image_admission_on_job_end()', 'EXECUTE'),
    'F2 the trigger function is executable by nobody';

  -- F3 the one browser function
  ASSERT has_function_privilege('authenticated', 'public.get_my_ai_image_access()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.get_my_ai_image_access()', 'EXECUTE'), 'F3 authenticated only';

  -- F4 every definer function pins its search_path; the admission RPC also bounds lock waits
  ASSERT (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp'])
            FROM pg_proc p WHERE p.oid IN (
              'public.ai_image_access(uuid)'::regprocedure, 'public.ai_image_window_state(uuid, text)'::regprocedure,
              'public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb)'::regprocedure,
              'public.settle_ai_image_admission(uuid, boolean)'::regprocedure,
              'public.settle_ai_image_admission_on_job_end()'::regprocedure, 'public.get_my_ai_image_access()'::regprocedure)),
    'F4 SECURITY DEFINER with search_path = public, pg_temp';
  ASSERT (SELECT p.proconfig @> ARRAY['lock_timeout=10s'] FROM pg_proc p
           WHERE p.oid = 'public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb)'::regprocedure),
    'F4 the admission RPC bounds its lock wait';

  -- F5 the trigger is the one the migration promises
  ASSERT (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.ai_generation_jobs'::regclass
             AND t.tgname = 'ai_image_admission_settle_on_job_end' AND NOT t.tgisinternal) = 1, 'F5 one settle trigger';

  -- F6 the purge cron (a database without pg_cron cannot hold it)
  IF to_regclass('cron.job') IS NOT NULL THEN
    ASSERT (SELECT count(*) FROM cron.job WHERE jobname = 'purge-ai-image-admissions') = 1, 'F6 purge cron exists once';
    ASSERT (SELECT schedule = '41 3 * * *' AND command LIKE '%ai_image_admissions%' AND command LIKE '%<> ''reserved''%'
              AND command LIKE '%30 days%' FROM cron.job WHERE jobname = 'purge-ai-image-admissions'),
      'F6 purge only finished rows older than 30 days';
  END IF;
END
$f$;

-- F7 the browser function returns the caller and only the caller
SELECT set_config('request.jwt.claims', '{"sub":"a1a10000-0000-4000-8000-000000000020","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a1a10000-0000-4000-8000-000000000020', true);
SET LOCAL ROLE authenticated;
DO $f7$
DECLARE
  r record;
  denied integer := 0;
BEGIN
  SELECT * INTO r FROM public.get_my_ai_image_access();
  ASSERT r.mode = 'trial' AND r.plan_slug = 'free' AND r.trial_limit = 3 AND r.trial_used = 2 AND r.trial_remaining = 1
         AND r.limit_hour = 3 AND r.limit_day = 6 AND r.used_hour = 0 AND r.used_day = 0 AND r.block_reason IS NULL
         AND r.retry_after_seconds IS NULL, format('F7 the caller''s own numbers: %s', r);
  ASSERT (SELECT count(*) FROM public.get_my_ai_image_access()) = 1, 'F7 exactly one row, the caller''s';
  BEGIN PERFORM count(*) FROM public.ai_image_trial_usage; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN PERFORM count(*) FROM public.ai_image_admissions; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN PERFORM public.ai_image_access('a1a10000-0000-4000-8000-000000000003'); EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN PERFORM public.admit_ai_image_request('a1a10000-0000-4000-8000-000000000020', 'browser-req-0001', false, NULL, NULL, NULL);
        EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN PERFORM public.settle_ai_image_admission(gen_random_uuid(), true); EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  ASSERT denied = 5, format('F7 a browser role is refused on both tables and every service function (%s of 5)', denied);
END
$f7$;
RESET ROLE;

-- F8 an admin sees no limits; a switched-off tier sees none either; the retry time is the real one
SELECT set_config('request.jwt.claims', '{"sub":"a1a10000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a1a10000-0000-4000-8000-000000000001', true);
SET LOCAL ROLE authenticated;
DO $f8a$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.get_my_ai_image_access();
  ASSERT r.mode = 'admin' AND r.plan_slug = 'admin' AND r.limit_hour IS NULL AND r.limit_day IS NULL AND r.used_hour IS NULL
         AND r.block_reason IS NULL AND r.trial_limit IS NULL, format('F8 an admin has no limits: %s', r);
END
$f8a$;
RESET ROLE;

SELECT set_config('request.jwt.claims', '{"sub":"a1a10000-0000-4000-8000-000000000030","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a1a10000-0000-4000-8000-000000000030', true);
SET LOCAL ROLE authenticated;
DO $f8b$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.get_my_ai_image_access();
  ASSERT r.mode = 'paid' AND r.plan_slug = 'pro' AND r.trial_limit IS NULL AND r.limit_hour = 10 AND r.limit_day = 20
         AND r.used_hour = 10 AND r.block_reason = 'hourly' AND r.retry_after_seconds = 600,
    format('F8 the UI wrapper shows what the admission would decide: %s', r);
END
$f8b$;
RESET ROLE;

UPDATE public.tier_rate_limits SET is_active = false WHERE plan_slug = 'pro' AND endpoint = 'generate-image';
SELECT set_config('request.jwt.claims', '{"sub":"a1a10000-0000-4000-8000-000000000030","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a1a10000-0000-4000-8000-000000000030', true);
SET LOCAL ROLE authenticated;
DO $f8c$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM public.get_my_ai_image_access();
  ASSERT r.mode = 'paid' AND r.limit_hour IS NULL AND r.limit_day IS NULL AND r.block_reason IS NULL,
    format('F8 a switched-off tier shows no window: %s', r);
END
$f8c$;
RESET ROLE;
UPDATE public.tier_rate_limits SET is_active = true WHERE plan_slug = 'pro' AND endpoint = 'generate-image';

-- F9 no identity, no row; anon is refused outright
SELECT set_config('request.jwt.claims', '', true);
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE authenticated;
DO $f9a$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.get_my_ai_image_access()), 'F9 no auth.uid() -> empty set';
END
$f9a$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $f9b$
DECLARE denied boolean := false;
BEGIN
  BEGIN PERFORM * FROM public.get_my_ai_image_access(); EXCEPTION WHEN insufficient_privilege THEN denied := true; END;
  ASSERT denied, 'F9 anon cannot run get_my_ai_image_access';
END
$f9b$;
RESET ROLE;

-- F10 positive control: the service role runs the admission RPC end to end
SET LOCAL ROLE service_role;
DO $f10$
DECLARE r jsonb;
BEGIN
  r := public.admit_ai_image_request('a1a10000-0000-4000-8000-000000000080', 'service-req-0001', false, NULL, NULL, NULL);
  ASSERT r ->> 'outcome' = 'admitted' AND r ->> 'access_mode' = 'trial', format('F10 service_role admission: %s', r);
END
$f10$;
RESET ROLE;

-- ===========================================================================
-- G  the delete trigger and the own-account refund (20261206120300)
-- ===========================================================================
DO $g$
DECLARE
  j uuid;
  tok uuid;
  adm uuid;
  ok boolean;
  r jsonb;
BEGIN
  -- G0 the delete trigger exists once, and nobody can run it by hand
  ASSERT (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = 'public.ai_generation_jobs'::regclass
             AND t.tgname = 'ai_image_admission_settle_on_job_delete' AND NOT t.tgisinternal) = 1,
    'G0 one delete settle trigger';
  ASSERT NOT has_function_privilege('service_role', 'public.settle_ai_image_admission_on_job_delete()', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.settle_ai_image_admission_on_job_delete()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.settle_ai_image_admission_on_job_delete()', 'EXECUTE'),
    'G0 the delete trigger function is executable by nobody';

  -- G1 a queued job that is deleted before it ran refunds the trial unit:
  --    nothing was billed, so the unit must come back
  r := pg_temp.aia_admit(pg_temp.aia_user(75), 'delete-req-0001', true, '{"prompt":"p"}'::jsonb);
  adm := (r ->> 'admission_id')::uuid;
  j := (r ->> 'job_id')::uuid;
  ASSERT pg_temp.aia_used(pg_temp.aia_user(75)) = 1 AND pg_temp.aia_state(j) = 'reserved', 'G1 charged and reserved';
  DELETE FROM public.ai_generation_jobs WHERE id = j;
  ASSERT (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'refunded'
     AND pg_temp.aia_used(pg_temp.aia_user(75)) = 0,
    'G1 deleting an undispatched queued job refunds the trial unit';

  -- G2 a running job that was already dispatched and is then deleted settles
  --    without a refund: the provider may already have billed it
  r := pg_temp.aia_admit(pg_temp.aia_user(76), 'delete-req-0002', true, '{"prompt":"p"}'::jsonb);
  adm := (r ->> 'admission_id')::uuid;
  j := (r ->> 'job_id')::uuid;
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = gen_random_uuid(), claimed_at = now(),
         attempts = 1, dispatched_at = now() WHERE id = j;
  DELETE FROM public.ai_generation_jobs WHERE id = j;
  ASSERT (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'settled'
     AND pg_temp.aia_used(pg_temp.aia_user(76)) = 1,
    'G2 deleting a dispatched running job settles without a refund';

  -- G3 an untagged job that ran on the user's OWN account gives the trial
  --    unit back: the user paid Higgsfield, so Postora must not charge them
  r := pg_temp.aia_admit(pg_temp.aia_user(77), 'byo-req-0001', true, '{"prompt":"p"}'::jsonb);
  adm := (r ->> 'admission_id')::uuid;
  j := (r ->> 'job_id')::uuid;
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1,
         dispatched_at = now() WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'succeeded', 'https://x.invalid/i.png', NULL, NULL, 'higgsfield', 'm',
                                     'byo', '{}'::jsonb);
  ASSERT ok AND (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'refunded'
     AND pg_temp.aia_used(pg_temp.aia_user(77)) = 0,
    'G3 an untagged job that succeeded on the own account refunds the trial unit';

  -- G4 a job tagged image_source = 'platform' keeps its unit even when the
  --    row reports the own account: the tag says the platform was asked to pay
  r := pg_temp.aia_admit(pg_temp.aia_user(78), 'platform-req-0001', true, '{"prompt":"p","image_source":"platform"}'::jsonb);
  adm := (r ->> 'admission_id')::uuid;
  j := (r ->> 'job_id')::uuid;
  tok := gen_random_uuid();
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1,
         dispatched_at = now() WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'succeeded', 'https://x.invalid/i.png', NULL, NULL, 'higgsfield', 'm',
                                     'byo', '{}'::jsonb);
  ASSERT ok AND (SELECT state FROM public.ai_image_admissions WHERE id = adm) = 'settled'
     AND pg_temp.aia_used(pg_temp.aia_user(78)) = 1,
    'G4 a job tagged image_source = platform keeps the trial unit';
END
$g$;

ROLLBACK;
\echo '=== ai_image_admission: ALL CHECKS PASSED ==='
