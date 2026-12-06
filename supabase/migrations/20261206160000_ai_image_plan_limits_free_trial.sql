-- ===========================================================================
-- AI image plan limits and the Free lifetime trial (Migration A of 3).
--
-- Plan:  docs/superpowers/plans/2026-12-06-ai-image-plan-limits-free-trial.md
--        (section 3 is this file; section 8 is the SQL suites).
-- Owner decisions: Pro 10/hour 20/day, Business 20/hour 60/day, Free 3
-- images per account for life (then locked, upgrade CTA). Admins are
-- unlimited on Postora-paid generation.
--
-- WHAT THIS ADDS
--   1. tier_rate_limits rows for 'generate-image' forced to the owner numbers
--      and to is_active = true (a one-time correction, see "Rollback").
--   2. ai_image_trial_usage   the lifetime counter, one row per user.
--   3. ai_image_admissions    the admission ledger. The original charge lives
--      here, never in mutable job params, so a refund can only undo the
--      charge that was actually taken.
--   4. ai_image_access / ai_image_window_state   the ONE definition of who a
--      user is (admin / paid / trial) and where they stand in the hourly and
--      daily windows. The admission RPC and the UI wrapper both call them, so
--      the screen and the server cannot disagree.
--   5. admit_ai_image_request   the single transaction that decides AND
--      records whether a Postora-paid generation may start: one advisory lock
--      per user, window count, api_logs row, trial charge, job enqueue and
--      ledger row. Any error aborts all of it, so the caller fails closed.
--   6. settle_ai_image_admission + a trigger on ai_generation_jobs   settle
--      the ledger exactly once and refund the trial unit only when nothing
--      billable happened or the worker positively reports a definite failure.
--   7. get_my_ai_image_access   the only thing a browser may call.
--   8. A daily pg_cron purge of settled admissions older than 30 days.
--   9. Plan feature text (Pro/Business/Free) rewritten idempotently.
--
-- WHY A LEDGER AND NOT A COUNTER ON THE JOB
--   Job params are rewritten by the worker (params || p_params), and the
--   sweep marks orphans that were dispatched as well as ones that never were
--   (error code 'ai_payload_missing' is written with no regard to dispatch).
--   So the refund rule keys on dispatched_at plus an explicit worker marker
--   (params.failure_class = 'definite'), not on error codes.
--
-- REFUND TABLE (trigger settle_ai_image_admission_on_job_end)
--   refund    ai_queue_timeout, ai_attempts_exhausted, an undispatched
--             ai_payload_missing, a worker 'refused' / 'failed' (marked
--             failure_class = 'definite').
--   no refund ai_interrupted, a dispatched ai_payload_missing,
--             ai_outcome_unknown, a dispatched failure with no marker (an old
--             worker, or a throw), and every 'succeeded'. A missing marker
--             reads as "not definite", so the safe default is no refund.
--
-- IDEMPOTENT, NO BEGIN/COMMIT: supabase/tests/ai_image_admission.sql applies
-- this file twice inside one transaction. APPLY AS supabase_admin: a REVOKE
-- issued by a non-owner is only a WARNING that changes nothing.
--
-- DEPLOY ORDER. Safe before any code change: no admission exists yet, so the
-- trigger is a no-op and enqueue_ai_image_job is untouched. The new Pro and
-- Business numbers start applying to the OLD generate-image handler at once.
-- The new handler needs these RPCs, so roll this file back LAST.
--
-- ROLLBACK (only after the old generate-image handler is live again):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DO $$ BEGIN
--     IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
--       PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'purge-ai-image-admissions';
--     END IF;
--   END $$;
--   DROP TRIGGER IF EXISTS ai_image_admission_settle_on_job_end ON public.ai_generation_jobs;
--   DROP FUNCTION IF EXISTS public.settle_ai_image_admission_on_job_end();
--   DROP FUNCTION IF EXISTS public.get_my_ai_image_access();
--   DROP FUNCTION IF EXISTS public.settle_ai_image_admission(uuid, boolean);
--   DROP FUNCTION IF EXISTS public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb);
--   DROP FUNCTION IF EXISTS public.ai_image_window_state(uuid, text);
--   DROP FUNCTION IF EXISTS public.ai_image_access(uuid);
--   DROP FUNCTION IF EXISTS public.ai_image_trial_limit();
--   DROP TABLE IF EXISTS public.ai_image_admissions;
--   -- The trial usage is the user's LIFETIME count. Dropping the table
--   -- gives every Free user their three images again, silently. Back it up
--   -- before the drop:
--   --   CREATE TABLE public.ai_image_trial_usage_backup AS
--   --     SELECT * FROM public.ai_image_trial_usage;
--   -- or drop only the functions and the triggers above and KEEP the table:
--   -- the counter then simply stops being read, and nothing is erased.
--   DROP TABLE IF EXISTS public.ai_image_trial_usage;
--   -- Restore the three generate-image tier rows and subscription_plans.features
--   -- from the snapshot taken before deploy (previous values were
--   -- free 2/10, pro 15/75, business 50/250 in the original seed, but the live
--   -- rows may have been tuned by an admin: use the snapshot, not these numbers).
--   COMMIT;
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Limits. Corrected whatever is live and enforced again if someone switched
--    them off; the admin page can still switch a tier row off afterwards (that
--    keeps its meaning: no windows for that plan) but never the lifetime trial.
-- ---------------------------------------------------------------------------
INSERT INTO public.tier_rate_limits (plan_slug, endpoint, max_requests_per_hour, max_requests_per_day, is_active)
VALUES
  ('free',     'generate-image',  3,  6, true),
  ('pro',      'generate-image', 10, 20, true),
  ('business', 'generate-image', 20, 60, true)
ON CONFLICT (plan_slug, endpoint) DO UPDATE
   SET max_requests_per_hour = EXCLUDED.max_requests_per_hour,
       max_requests_per_day  = EXCLUDED.max_requests_per_day,
       is_active             = true,
       updated_at            = now();

-- ---------------------------------------------------------------------------
-- 2. Lifetime trial counter. No client grants: the browser reads it only
--    through get_my_ai_image_access().
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_image_trial_usage (
  user_id     uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  images_used integer NOT NULL DEFAULT 0 CHECK (images_used >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 3. Admission ledger. UNIQUE (user_id, request_id) is the idempotency key of
--    a retried request; job_id is kept so the job-end trigger can find it.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_image_admissions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  request_id     text NOT NULL CHECK (length(request_id) BETWEEN 8 AND 100),
  access_mode    text NOT NULL CHECK (access_mode IN ('admin', 'paid', 'trial')),
  plan_slug      text NOT NULL,
  trial_charged  boolean NOT NULL DEFAULT false,
  job_id         uuid REFERENCES public.ai_generation_jobs (id) ON DELETE SET NULL,
  state          text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'settled', 'refunded')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  settled_at     timestamptz,
  UNIQUE (user_id, request_id)
);

CREATE INDEX IF NOT EXISTS ai_image_admissions_job_idx
  ON public.ai_image_admissions (job_id) WHERE job_id IS NOT NULL;
-- Serves the purge cron below, which only ever looks at finished rows.
CREATE INDEX IF NOT EXISTS ai_image_admissions_purge_idx
  ON public.ai_image_admissions (settled_at) WHERE state <> 'reserved';

-- Service-only tables: RLS on, an explicit deny for the browser roles (so the
-- intent is visible in the catalog, not only implied by the revoke), and no
-- client grants at all.
ALTER TABLE public.ai_image_trial_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_image_admissions  ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_image_trial_usage_no_client_access ON public.ai_image_trial_usage;
CREATE POLICY ai_image_trial_usage_no_client_access ON public.ai_image_trial_usage
  AS PERMISSIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS ai_image_admissions_no_client_access ON public.ai_image_admissions;
CREATE POLICY ai_image_admissions_no_client_access ON public.ai_image_admissions
  AS PERMISSIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

REVOKE ALL ON TABLE public.ai_image_trial_usage FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ai_image_admissions  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_image_trial_usage TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_image_admissions  TO service_role;

COMMENT ON TABLE public.ai_image_trial_usage IS
  'Lifetime count of Postora-paid AI images a Free user has used (limit: ai_image_trial_limit()). Written only by admit_ai_image_request / settle_ai_image_admission.';
COMMENT ON TABLE public.ai_image_admissions IS
  'One row per admitted Postora-paid image request: the original charge, so a refund can only undo what was taken. UNIQUE (user_id, request_id) makes a client retry a no-op.';

-- ---------------------------------------------------------------------------
-- 4. The trial size, in one place.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ai_image_trial_limit()
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$ SELECT 3 $$;

-- ---------------------------------------------------------------------------
-- 5. Who is this user for AI images? The subscription is picked with the same
--    rule as effective_user_quotas (20260823140100): active or past_due, latest
--    period end, then created_at, then id. The winning row is chosen FIRST and
--    its slug classified SECOND, so an older Pro row can never outvote a newer
--    Free one. past_due stays paid. Admins are classified first.
--    Trial columns are filled for mode 'trial' only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ai_image_access(p_user_id uuid)
RETURNS TABLE (
  mode            text,
  plan_slug       text,
  trial_limit     integer,
  trial_used      integer,
  trial_remaining integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH base AS (
    SELECT
      EXISTS (SELECT 1 FROM public.user_roles ur
               WHERE ur.user_id = p_user_id AND ur.role = 'admin') AS is_admin,
      (SELECT sp.slug
         FROM public.user_subscriptions us
         JOIN public.subscription_plans sp ON sp.id = us.plan_id
        WHERE us.user_id = p_user_id AND us.status IN ('active', 'past_due')
        ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
        LIMIT 1) AS slug,
      COALESCE((SELECT t.images_used FROM public.ai_image_trial_usage t
                 WHERE t.user_id = p_user_id), 0) AS used
  ), classified AS (
    SELECT CASE WHEN b.is_admin THEN 'admin'
                WHEN COALESCE(b.slug, '') IN ('pro', 'business') THEN 'paid'
                ELSE 'trial' END AS m,
           b.slug, b.used
      FROM base b
  )
  SELECT c.m,
         CASE c.m WHEN 'admin' THEN 'admin' WHEN 'paid' THEN c.slug ELSE 'free' END,
         CASE WHEN c.m = 'trial' THEN public.ai_image_trial_limit() END,
         CASE WHEN c.m = 'trial' THEN c.used END,
         CASE WHEN c.m = 'trial' THEN GREATEST(0, public.ai_image_trial_limit() - c.used) END
    FROM classified c
   WHERE p_user_id IS NOT NULL;
$$;

-- ---------------------------------------------------------------------------
-- 6. The hourly and daily windows for one user and one rate plan.
--    Limits: a live user_rate_limits override first (same hourly/daily
--    conversion as the old handler), else the tier row, else literals.
--    enforced = false only when the tier row is switched off (an override
--    always enforces). block_reason is NULL when not enforced.
--    retry_after_seconds: when the K-th oldest row of the blocking window
--    leaves it, K = used - limit + 1 (equal to "the oldest row" in the normal
--    case used = limit), at least 1.
--    api_logs counts ATTEMPTS, not finished images, by design.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ai_image_window_state(p_user_id uuid, p_rate_plan text)
RETURNS TABLE (
  enforced            boolean,
  limit_hour          integer,
  limit_day           integer,
  used_hour           integer,
  used_day            integer,
  block_reason        text,
  retry_after_seconds integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_max       integer;
  v_minutes   integer;
  v_tier      public.tier_rate_limits;
  v_enforced  boolean := true;
  v_lim_hour  integer;
  v_lim_day   integer;
  v_used_hour integer;
  v_used_day  integer;
  v_reason    text;
  v_oldest    timestamptz;
  v_retry     integer;
BEGIN
  SELECT url.max_requests, url.window_minutes INTO v_max, v_minutes
    FROM public.user_rate_limits url
   WHERE url.user_id = p_user_id AND url.endpoint = 'generate-image'
     AND (url.expires_at IS NULL OR url.expires_at > now());

  IF FOUND THEN
    IF v_minutes <= 60 THEN
      v_lim_hour := v_max;
      v_lim_day  := LEAST(v_max::bigint * 24, 2147483647)::integer;
    ELSE
      v_lim_hour := ceil(v_max::numeric / 24)::integer;
      v_lim_day  := v_max;
    END IF;
  ELSE
    SELECT * INTO v_tier FROM public.tier_rate_limits t
     WHERE t.plan_slug = p_rate_plan AND t.endpoint = 'generate-image';
    IF FOUND THEN
      v_lim_hour := v_tier.max_requests_per_hour;
      v_lim_day  := v_tier.max_requests_per_day;
      v_enforced := v_tier.is_active;
    ELSE
      v_lim_hour := CASE p_rate_plan WHEN 'pro' THEN 10 WHEN 'business' THEN 20 ELSE 3 END;
      v_lim_day  := CASE p_rate_plan WHEN 'pro' THEN 20 WHEN 'business' THEN 60 ELSE 6 END;
    END IF;
  END IF;

  SELECT count(*) FILTER (WHERE l.created_at >= now() - interval '1 hour'), count(*)
    INTO v_used_hour, v_used_day
    FROM public.api_logs l
   WHERE l.user_id = p_user_id AND l.endpoint = 'generate-image'
     AND l.created_at >= now() - interval '24 hours';

  IF v_enforced THEN
    IF v_used_hour >= v_lim_hour THEN
      v_reason := 'hourly';
      SELECT l.created_at INTO v_oldest
        FROM public.api_logs l
       WHERE l.user_id = p_user_id AND l.endpoint = 'generate-image'
         AND l.created_at >= now() - interval '1 hour'
       ORDER BY l.created_at ASC
       OFFSET GREATEST(0, v_used_hour - v_lim_hour) LIMIT 1;
      v_retry := ceil(extract(epoch FROM (COALESCE(v_oldest, now()) + interval '1 hour' - now())))::integer;
    ELSIF v_used_day >= v_lim_day THEN
      v_reason := 'daily';
      SELECT l.created_at INTO v_oldest
        FROM public.api_logs l
       WHERE l.user_id = p_user_id AND l.endpoint = 'generate-image'
         AND l.created_at >= now() - interval '24 hours'
       ORDER BY l.created_at ASC
       OFFSET GREATEST(0, v_used_day - v_lim_day) LIMIT 1;
      v_retry := ceil(extract(epoch FROM (COALESCE(v_oldest, now()) + interval '24 hours' - now())))::integer;
    END IF;
  END IF;

  RETURN QUERY SELECT v_enforced, v_lim_hour, v_lim_day, v_used_hour, v_used_day,
                      v_reason, CASE WHEN v_reason IS NULL THEN NULL ELSE GREATEST(1, v_retry) END;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. The admission RPC. ONE transaction decides and records:
--      replay check -> access -> trial gate -> windows -> api_logs row ->
--      trial charge -> job enqueue -> ledger row.
--    The advisory lock serialises one user's admissions, so the window count,
--    the log row, the trial unit and the enqueue see one stable picture; other
--    users never wait on each other. There is NO EXCEPTION block on purpose:
--    any error aborts the whole transaction (nothing logged, charged or
--    queued) and reaches the caller as an RPC error, which the handler maps
--    to a fail-closed 503. The lock_timeout keeps an abandoned lock holder
--    from hanging the handler: the waiter errors out instead.
--    Outcomes (jsonb 'outcome'): replayed | trial_exhausted | rate_limited |
--    admitted. Window fields are NULL for admins and for a switched-off tier.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admit_ai_image_request(
  p_user_id    uuid,
  p_request_id text,
  p_async      boolean,
  p_model_id   text,
  p_params     jsonb,
  p_references jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '10s'
AS $$
DECLARE
  v_adm        public.ai_image_admissions;
  v_access     record;
  v_win        record;
  v_rate_plan  text;
  v_job        uuid;
  v_used       integer;
  v_lim_hour   integer;
  v_lim_day    integer;
  v_rem_hour   integer;
  v_rem_day    integer;
BEGIN
  IF p_user_id IS NULL OR p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 8 AND 100
     OR (p_async AND (p_params IS NULL OR jsonb_typeof(p_params) <> 'object')) THEN
    RAISE EXCEPTION 'admit_ai_image_request: bad arguments' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('ai_image_admission:' || p_user_id::text, 0));

  -- A retry of an admitted request charges nothing and returns the same job.
  SELECT * INTO v_adm FROM public.ai_image_admissions a
   WHERE a.user_id = p_user_id AND a.request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'replayed', 'admission_id', v_adm.id, 'job_id', v_adm.job_id,
                              'access_mode', v_adm.access_mode, 'state', v_adm.state);
  END IF;

  SELECT * INTO v_access FROM public.ai_image_access(p_user_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'admit_ai_image_request: no access row' USING ERRCODE = 'P0002';
  END IF;

  IF v_access.mode = 'trial' AND v_access.trial_remaining <= 0 THEN
    RETURN jsonb_build_object('outcome', 'trial_exhausted',
                              'trial_limit', v_access.trial_limit, 'trial_used', v_access.trial_used);
  END IF;

  -- Admins skip the windows and the trial: they never spend a plan entitlement.
  IF v_access.mode <> 'admin' THEN
    v_rate_plan := CASE WHEN v_access.mode = 'trial' THEN 'free' ELSE v_access.plan_slug END;
    SELECT * INTO v_win FROM public.ai_image_window_state(p_user_id, v_rate_plan);
    IF v_win.enforced THEN
      IF v_win.block_reason IS NOT NULL THEN
        RETURN jsonb_build_object('outcome', 'rate_limited', 'block_reason', v_win.block_reason,
          'limit_hour', v_win.limit_hour, 'limit_day', v_win.limit_day,
          'remaining_hour', GREATEST(0, v_win.limit_hour - v_win.used_hour),
          'remaining_day', GREATEST(0, v_win.limit_day - v_win.used_day),
          'retry_after_seconds', v_win.retry_after_seconds);
      END IF;
      v_lim_hour := v_win.limit_hour;
      v_lim_day  := v_win.limit_day;
      v_rem_hour := GREATEST(0, v_win.limit_hour - v_win.used_hour - 1);
      v_rem_day  := GREATEST(0, v_win.limit_day - v_win.used_day - 1);
    END IF;
  END IF;

  INSERT INTO public.api_logs (user_id, endpoint, method, status_code, ip_address)
  VALUES (p_user_id, 'generate-image', 'POST', 200, '0.0.0.0');

  IF v_access.mode = 'trial' THEN
    -- The WHERE makes a lost race impossible even without the lock: the row
    -- is only bumped while it is still below the limit.
    INSERT INTO public.ai_image_trial_usage AS t (user_id, images_used)
    VALUES (p_user_id, 1)
    ON CONFLICT (user_id) DO UPDATE
       SET images_used = t.images_used + 1, updated_at = now()
     WHERE t.images_used < public.ai_image_trial_limit()
    RETURNING t.images_used INTO v_used;
    IF v_used IS NULL THEN
      RAISE EXCEPTION 'admit_ai_image_request: trial changed under lock' USING ERRCODE = '40001';
    END IF;
  END IF;

  IF p_async THEN
    v_job := public.enqueue_ai_image_job(p_user_id, p_model_id, p_params, p_references);
  END IF;

  INSERT INTO public.ai_image_admissions (user_id, request_id, access_mode, plan_slug, trial_charged, job_id)
  VALUES (p_user_id, p_request_id, v_access.mode, v_access.plan_slug, v_access.mode = 'trial', v_job)
  RETURNING * INTO v_adm;

  RETURN jsonb_build_object('outcome', 'admitted', 'admission_id', v_adm.id, 'job_id', v_job,
    'access_mode', v_access.mode, 'plan_slug', v_access.plan_slug,
    'limit_hour', v_lim_hour, 'limit_day', v_lim_day,
    'remaining_hour', v_rem_hour, 'remaining_day', v_rem_day,
    'trial', CASE WHEN v_access.mode = 'trial'
                  THEN jsonb_build_object('limit', v_access.trial_limit, 'used', v_used,
                                          'remaining', v_access.trial_limit - v_used) END);
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Settlement. Exactly once: only a 'reserved' row can be settled. A refund
--    returns the trial unit only when this admission actually charged one.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_ai_image_admission(p_admission_id uuid, p_refund boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user  uuid;
  v_state text;
BEGIN
  UPDATE public.ai_image_admissions a
     SET state = CASE WHEN COALESCE(p_refund, false) AND a.trial_charged THEN 'refunded' ELSE 'settled' END,
         settled_at = now()
   WHERE a.id = p_admission_id AND a.state = 'reserved'
  RETURNING a.user_id, a.state INTO v_user, v_state;

  IF v_user IS NULL THEN
    RETURN false;
  END IF;

  IF v_state = 'refunded' THEN
    UPDATE public.ai_image_trial_usage t
       SET images_used = t.images_used - 1, updated_at = now()
     WHERE t.user_id = v_user AND t.images_used > 0;
  END IF;
  RETURN true;
END;
$$;

-- The job-end hook. Fires once, on the transition out of queued/running into
-- a terminal state, for image jobs only. The refund rule is in the header.
CREATE OR REPLACE FUNCTION public.settle_ai_image_admission_on_job_end()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_adm_id uuid;
  v_refund boolean;
BEGIN
  SELECT a.id INTO v_adm_id FROM public.ai_image_admissions a
   WHERE a.job_id = NEW.id AND a.state = 'reserved';
  IF v_adm_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_refund := NEW.status <> 'succeeded'
          AND (NEW.dispatched_at IS NULL OR COALESCE(NEW.params ->> 'failure_class', '') = 'definite');

  PERFORM public.settle_ai_image_admission(v_adm_id, v_refund);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS ai_image_admission_settle_on_job_end ON public.ai_generation_jobs;
CREATE TRIGGER ai_image_admission_settle_on_job_end
  AFTER UPDATE ON public.ai_generation_jobs
  FOR EACH ROW
  WHEN (OLD.status IN ('queued', 'running')
        AND NEW.status IN ('succeeded', 'failed', 'timeout')
        AND NEW.modality = 'image')
  EXECUTE FUNCTION public.settle_ai_image_admission_on_job_end();

-- ---------------------------------------------------------------------------
-- 9. The browser's view of the same truth. auth.uid() is the only subject;
--    window columns are NULL for admins and for a tier that is switched off.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_my_ai_image_access()
RETURNS TABLE (
  mode                text,
  plan_slug           text,
  trial_limit         integer,
  trial_used          integer,
  trial_remaining     integer,
  limit_hour          integer,
  limit_day           integer,
  used_hour           integer,
  used_day            integer,
  block_reason        text,
  retry_after_seconds integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  v_access record;
  v_win    record;
BEGIN
  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  SELECT * INTO v_access FROM public.ai_image_access(v_uid);
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_access.mode = 'admin' THEN
    RETURN QUERY SELECT v_access.mode, v_access.plan_slug, NULL::integer, NULL::integer, NULL::integer,
                        NULL::integer, NULL::integer, NULL::integer, NULL::integer, NULL::text, NULL::integer;
    RETURN;
  END IF;

  SELECT * INTO v_win FROM public.ai_image_window_state(
    v_uid, CASE WHEN v_access.mode = 'trial' THEN 'free' ELSE v_access.plan_slug END);

  IF v_win.enforced THEN
    RETURN QUERY SELECT v_access.mode, v_access.plan_slug, v_access.trial_limit, v_access.trial_used,
                        v_access.trial_remaining, v_win.limit_hour, v_win.limit_day, v_win.used_hour,
                        v_win.used_day, v_win.block_reason, v_win.retry_after_seconds;
  ELSE
    RETURN QUERY SELECT v_access.mode, v_access.plan_slug, v_access.trial_limit, v_access.trial_used,
                        v_access.trial_remaining, NULL::integer, NULL::integer, NULL::integer,
                        NULL::integer, NULL::text, NULL::integer;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Grants. service_role runs the RPCs; the browser gets exactly one
--     function. The trigger function is executable by nobody.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.ai_image_trial_limit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ai_image_access(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ai_image_window_state(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_ai_image_admission(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_ai_image_admission_on_job_end() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.get_my_ai_image_access() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.ai_image_trial_limit() TO service_role;
GRANT EXECUTE ON FUNCTION public.ai_image_access(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.ai_image_window_state(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admit_ai_image_request(uuid, text, boolean, text, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_ai_image_admission(uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_my_ai_image_access() TO authenticated;

-- ---------------------------------------------------------------------------
-- 11. Purge: finished admissions older than 30 days. A replay of a request
--     older than that is simply a new request. Guarded like the worker crons
--     of 20261107120000: a database without pg_cron skips it with a notice.
-- ---------------------------------------------------------------------------
DO $do_cron_ai_image_admissions$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE NOTICE 'pg_cron missing; purge-ai-image-admissions not scheduled';
    RETURN;
  END IF;
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'purge-ai-image-admissions';
  PERFORM cron.schedule('purge-ai-image-admissions', '41 3 * * *', $cron$
    DELETE FROM public.ai_image_admissions
     WHERE state <> 'reserved' AND settled_at < now() - interval '30 days';
  $cron$);
END
$do_cron_ai_image_admissions$;

-- ---------------------------------------------------------------------------
-- 12. Plan feature text. The strings are stored in plain English and ARE
--     translated for the UI: src/lib/planFeatureLabel.ts translates exactly
--     the three strings this section writes and passes every other feature
--     string through unchanged (the plan features are editable by an admin,
--     so an unknown string must never be swallowed). Idempotent: the first
--     entry this feature owns is replaced in place (or appended when there is
--     none) and any further duplicate is dropped.
--
--     Only the labels of this feature are rewritten: the legacy seed
--     "AI Image Generation", the trial label and the canonical rate shape.
--     A feature an admin wrote that merely starts with the same words
--     ("AI Image Generation with brand presets") is left untouched, because
--     the translator passes every unknown string through unchanged.
-- ---------------------------------------------------------------------------
DO $features$
DECLARE
  v_plan  record;
  v_elem  jsonb;
  v_out   jsonb;
  v_put   boolean;
  v_text  text;
BEGIN
  FOR v_plan IN
    SELECT sp.id, sp.features, w.label
      FROM public.subscription_plans sp
      JOIN (VALUES ('free',     '3 Free AI Images (one-time trial)'),
                   ('pro',      'AI Image Generation (10/hour, 20/day)'),
                   ('business', 'AI Image Generation (20/hour, 60/day)')) AS w(slug, label)
        ON w.slug = sp.slug
     WHERE jsonb_typeof(sp.features) = 'array'
  LOOP
    v_out := '[]'::jsonb;
    v_put := false;
    FOR v_elem IN
      SELECT e.value FROM jsonb_array_elements(v_plan.features) WITH ORDINALITY AS e(value, ord) ORDER BY e.ord
    LOOP
      v_text := lower(btrim(v_elem #>> '{}'));
      IF jsonb_typeof(v_elem) = 'string'
         AND (v_text IN ('ai image generation', '3 free ai images (one-time trial)')
              OR v_text ~ '^ai image generation \( *\d+ */ *hour *, *\d+ */ *day *\)$') THEN
        IF NOT v_put THEN
          v_out := v_out || to_jsonb(v_plan.label);
          v_put := true;
        END IF;
      ELSE
        v_out := v_out || v_elem;
      END IF;
    END LOOP;
    IF NOT v_put THEN
      v_out := v_out || to_jsonb(v_plan.label);
    END IF;
    UPDATE public.subscription_plans SET features = v_out
     WHERE id = v_plan.id AND features IS DISTINCT FROM v_out;
  END LOOP;
END
$features$;
