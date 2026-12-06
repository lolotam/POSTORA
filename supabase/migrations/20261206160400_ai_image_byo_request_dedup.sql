-- ===========================================================================
-- AI image own-account request de-duplication, and the refund of a trial unit
-- for an own-account image with an unknown outcome
-- (Migration E of the AI image plan work).
--
-- WHY
--   1. An own-account (BYO) request dropped its request_id on the floor: the
--      handler never passed it on, so a client that retried after a network
--      failure started a SECOND generation on the user's own Higgsfield
--      account. Postora pays nothing in that case, so the plan windows and the
--      Free trial are the wrong place to fix it: the double charge lands on
--      the user's own account, and only a per-request key stops it.
--   2. An untagged (legacy) request may run on the caller's OWN Higgsfield
--      account. When that run ended with an unknown outcome, the admission
--      kept the Free trial unit: the provider may have billed the USER, but
--      Postora paid nothing for that image, so no trial unit may be spent on
--      it. The success case of this rule is already in Migration D; this
--      migration adds the unknown-outcome case.
--
-- WHAT THIS ADDS
--   1. ai_generation_jobs.request_id  a nullable column, so a job can carry
--      the client id of the attempt that created it.
--   2. A partial UNIQUE index on (user_id, request_id) for image jobs: one
--      job per request id per user, and only for the rows that carry one.
--      NULL request ids (every job of today) are outside the index.
--   3. enqueue_ai_image_job_by_request()  the queueing path that returns the
--      job of the first attempt on a replay instead of queueing a second one.
--   4. settle_ai_image_admission_on_job_end()  the body of Migration D with
--      one more refund: an untagged own-account job that ended with an
--      unknown outcome gives the Free trial unit back.
--
-- RLS AND GRANTS
--   ai_generation_jobs keeps the RLS it has; the new column and the new
--   index change nothing for the browser. The new function is service_role
--   only, like enqueue_ai_image_job.
--
-- IDEMPOTENT, NO BEGIN/COMMIT: supabase/tests/ai_image_byo_request_dedup.sql
-- applies this file twice inside one transaction. APPLY AS supabase_admin: a
-- REVOKE issued by a non-owner is only a WARNING that changes nothing.
--
-- DEPLOY ORDER: after 20261206160300 (Migration D), whose job-end trigger
-- body this file replaces. Safe with the old generate-image handler: nothing
-- calls the new function yet, and the new column is nullable.
--
-- ROLLBACK (only once the new generate-image handler is gone):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP FUNCTION IF EXISTS public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text);
--   DROP INDEX IF EXISTS public.ai_generation_jobs_image_request_id_uniq;
--   ALTER TABLE public.ai_generation_jobs DROP CONSTRAINT IF EXISTS ai_generation_jobs_request_id_length;
--   ALTER TABLE public.ai_generation_jobs DROP COLUMN IF EXISTS request_id;
--   -- The job-end trigger: restore the body of 20261206160300 (section 3):
--   --   CREATE OR REPLACE FUNCTION public.settle_ai_image_admission_on_job_end()
--   --   ... (copy the body of 20261206160300_ai_image_admission_job_delete.sql,
--   --        section 3, over this file's section 4)
--   COMMIT;
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The request id of the attempt that created the job. NULL for every job
--    of today, so the column changes nothing for the rows that already exist.
-- ---------------------------------------------------------------------------
ALTER TABLE public.ai_generation_jobs ADD COLUMN IF NOT EXISTS request_id text;

DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_generation_jobs_request_id_length'
      AND conrelid = 'public.ai_generation_jobs'::regclass
  ) THEN
    ALTER TABLE public.ai_generation_jobs
      ADD CONSTRAINT ai_generation_jobs_request_id_length
      CHECK (request_id IS NULL OR length(request_id) BETWEEN 8 AND 100);
  END IF;
END
$check$;

COMMENT ON COLUMN public.ai_generation_jobs.request_id IS
  'The client id of the attempt that created this job. Together with the partial unique index below it makes an own-account image request idempotent: one job per (user_id, request_id).';

-- ---------------------------------------------------------------------------
-- 2. The idempotency key. PARTIAL, so the rows without a request id (every
--    job of today, and every job of a caller that sends none) are outside it
--    and can never collide with each other.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS ai_generation_jobs_image_request_id_uniq
  ON public.ai_generation_jobs (user_id, request_id)
  WHERE modality = 'image' AND request_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Queueing an own-account image job with its request id.
--
--    The insert carries the request id and the partial unique index decides
--    the race: the first attempt inserts the job, a replay conflicts and
--    returns the job of the first attempt without inserting a second one.
--    The payload row is written only for the job this call created.
--
--    A NULL request id means "no de-duplication": the insert always happens,
--    exactly like enqueue_ai_image_job.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enqueue_ai_image_job_by_request(
  p_user_id uuid,
  p_model_id text,
  p_params jsonb,
  p_references jsonb,
  p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_user_id IS NULL OR p_params IS NULL OR jsonb_typeof(p_params) <> 'object' THEN
    RAISE EXCEPTION 'enqueue_ai_image_job_by_request: user and params object are required' USING ERRCODE = '22023';
  END IF;
  IF p_request_id IS NOT NULL AND length(p_request_id) NOT BETWEEN 8 AND 100 THEN
    RAISE EXCEPTION 'enqueue_ai_image_job_by_request: bad request id' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.ai_generation_jobs
    (user_id, provider, model_id, modality, credential_source, status, params, request_id)
  VALUES (p_user_id, 'postora', COALESCE(NULLIF(p_model_id, ''), 'auto'), 'image',
          CASE WHEN p_params ->> 'image_source' = 'byo' THEN 'byo' ELSE 'platform' END,
          'queued', p_params || jsonb_build_object('worker', true), p_request_id)
  ON CONFLICT (user_id, request_id) WHERE modality = 'image' AND request_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    -- The replay: the job of the first attempt, untouched.
    SELECT j.id INTO v_id FROM public.ai_generation_jobs j
     WHERE j.user_id = p_user_id AND j.request_id = p_request_id AND j.modality = 'image';
    RETURN jsonb_build_object('outcome', 'replayed', 'job_id', v_id);
  END IF;

  INSERT INTO public.ai_image_job_payloads (job_id, reference_images)
  VALUES (v_id, COALESCE(p_references, '[]'::jsonb));
  RETURN jsonb_build_object('outcome', 'queued', 'job_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text) TO service_role;

COMMENT ON FUNCTION public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text) IS
  'Queues an image job with the client id of the attempt. A replay of the same (user_id, request_id) returns the job of the first attempt instead of queueing a second one.';

-- ---------------------------------------------------------------------------
-- 4. The job-end hook, with one more refund.
--
--    A SUCCESS that ran on the caller's own Higgsfield account on an untagged
--    job gives the trial unit back (Migration D). An UNKNOWN OUTCOME on that
--    same job gives it back too: the provider may have billed the USER, but
--    Postora paid nothing for that image.
--
--    A job tagged image_source = 'platform' asked the platform to pay and
--    keeps its unit. Everything else is the body of Migration D unchanged.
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
           AND (NEW.params ->> 'image_source') IS NULL)
       OR (NEW.status = 'failed'
           AND NEW.credential_source = 'byo'
           AND (NEW.params ->> 'image_source') IS NULL
           AND COALESCE(NEW.params ->> 'error_code', '') = 'ai_outcome_unknown');

  PERFORM public.settle_ai_image_admission(v_adm_id, v_refund);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.settle_ai_image_admission_on_job_end() FROM PUBLIC, anon, authenticated, service_role;
