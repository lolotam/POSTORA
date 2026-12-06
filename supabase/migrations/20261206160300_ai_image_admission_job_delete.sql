-- ===========================================================================
-- AI image admission: settle a deleted job, and refund an own-account image
-- (Migration D of 3; the follow-up to 20261206160000).
--
-- WHY
--   1. A queued or running image job that is DELETED never reached the
--      job-end trigger: that one watches an UPDATE into a terminal state, so
--      the admission stayed 'reserved' forever and the Free trial unit was
--      spent on an image that will never exist. A delete trigger settles the
--      admission: nothing was billable unless the job was already
--      dispatched, so an undispatched job refunds and a dispatched one only
--      settles.
--   2. An untagged (legacy) request may run on the caller's OWN Higgsfield
--      account: the worker resolves the user's own credential first. The
--      admission charged a trial unit for an image the user paid for
--      themselves, so a success that reports credential_source = 'byo' on an
--      untagged job gives the unit back. A job explicitly tagged
--      image_source = 'platform' keeps its unit: the platform was asked to
--      pay.
--
-- WHAT THIS ADDS
--   1. settle_ai_image_admission_on_job_delete()  the BEFORE DELETE hook.
--   2. ai_image_admission_settle_on_job_delete      the trigger itself.
--   3. settle_ai_image_admission_on_job_end()       the earlier body of
--      20261206160000 with the own-account refund added.
--
-- IDEMPOTENT, NO BEGIN/COMMIT: supabase/tests/ai_image_admission.sql applies
-- this file inside its transaction. APPLY AS supabase_admin: a REVOKE issued
-- by a non-owner is only a WARNING that changes nothing.
--
-- ROLLBACK (only once the delete trigger is no longer wanted):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER IF EXISTS ai_image_admission_settle_on_job_delete ON public.ai_generation_jobs;
--   DROP FUNCTION IF EXISTS public.settle_ai_image_admission_on_job_delete();
--   -- Restore the earlier body of settle_ai_image_admission_on_job_end from
--   -- 20261206160000_ai_image_plan_limits_free_trial.sql (section 8):
--   CREATE OR REPLACE FUNCTION public.settle_ai_image_admission_on_job_end()
--   RETURNS trigger
--   LANGUAGE plpgsql
--   SECURITY DEFINER
--   SET search_path = public, pg_temp
--   AS $$
--   DECLARE
--     v_adm_id uuid;
--     v_refund boolean;
--   BEGIN
--     SELECT a.id INTO v_adm_id FROM public.ai_image_admissions a
--      WHERE a.job_id = NEW.id AND a.state = 'reserved';
--     IF v_adm_id IS NULL THEN
--       RETURN NULL;
--     END IF;
--
--     v_refund := NEW.status <> 'succeeded'
--             AND (NEW.dispatched_at IS NULL OR COALESCE(NEW.params ->> 'failure_class', '') = 'definite');
--
--     PERFORM public.settle_ai_image_admission(v_adm_id, v_refund);
--     RETURN NULL;
--   END;
--   $$;
--   COMMIT;
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The delete hook. It runs BEFORE the row disappears, while the admission
--    still points at it. 'reserved' is the only state it settles, so a job
--    that was already settled stays settled: exactly one settlement per
--    admission, whichever trigger gets there first.
--    A job that was never dispatched billed nobody, so it refunds; a
--    dispatched one may already have cost the provider, so it only settles.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_ai_image_admission_on_job_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_adm_id uuid;
BEGIN
  SELECT a.id INTO v_adm_id FROM public.ai_image_admissions a
   WHERE a.job_id = OLD.id AND a.state = 'reserved';
  IF v_adm_id IS NULL THEN
    RETURN OLD;
  END IF;

  PERFORM public.settle_ai_image_admission(v_adm_id, OLD.dispatched_at IS NULL);
  RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. The trigger. Only a queued or running image job is settled on delete: a
--    job in a terminal state has already been through the job-end trigger, and
--    a video job never had an image admission.
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS ai_image_admission_settle_on_job_delete ON public.ai_generation_jobs;
CREATE TRIGGER ai_image_admission_settle_on_job_delete
  BEFORE DELETE ON public.ai_generation_jobs
  FOR EACH ROW
  WHEN (OLD.modality = 'image' AND OLD.status IN ('queued', 'running'))
  EXECUTE FUNCTION public.settle_ai_image_admission_on_job_delete();

-- ---------------------------------------------------------------------------
-- 3. The job-end hook, with one more refund: a SUCCESS that ran on the
--    caller's own Higgsfield account (credential_source = 'byo') on an
--    untagged job. The user paid Higgsfield directly, so no trial unit may be
--    spent on it. A job tagged image_source = 'platform' asked the platform
--    to pay and keeps its unit. Everything else is the body of 20261206160000
--    unchanged: the failure refund table in that migration's header still
--    describes the rule.
-- ---------------------------------------------------------------------------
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

  v_refund := (NEW.status <> 'succeeded'
          AND (NEW.dispatched_at IS NULL OR COALESCE(NEW.params ->> 'failure_class', '') = 'definite'))
       OR (NEW.status = 'succeeded'
           AND NEW.credential_source = 'byo'
           AND (NEW.params ->> 'image_source') IS NULL);

  PERFORM public.settle_ai_image_admission(v_adm_id, v_refund);
  RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Grants. The trigger function is executable by nobody: only the trigger
--    runs it, and the trigger runs as its owner.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.settle_ai_image_admission_on_job_delete() FROM PUBLIC, anon, authenticated, service_role;
