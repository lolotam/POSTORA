-- =========================================================================
-- AI image: reserve the own-account request id BEFORE a synchronous
-- generation (the follow-up to 20261206160400).
--
-- WHY
--   The own-account (BYO) synchronous path looked for the request id BEFORE
--   the run and wrote the job row AFTER it. Two concurrent requests with the
--   same id therefore both saw no row, both called Higgsfield — the USER
--   paid twice — and the second insert then hit the unique index
--   ai_generation_jobs_image_request_id_uniq. The caller lost an image that
--   had already been paid for.
--
-- WHAT THIS ADDS
--   reserve_ai_image_byo_request()  the reservation: ONE insert that takes
--   the (user_id, request_id) key BEFORE the provider is called. The partial
--   unique index decides the race, so exactly one attempt reaches the
--   provider; every other attempt is told the request already exists and
--   never calls it.
--
--   The row it writes is a 'running' image job with credential_source 'byo'.
--   The handler settles that SAME row when the attempt ends (succeeded with
--   the result url, or failed with the error code), so a paid call can never
--   be followed by an insert that violates the unique index.
--
--   The request id is the only key: the reservation is per (user_id,
--   request_id), exactly like the index it relies on.
--
--   sweep_ai_image_jobs()  the SAME sweep the image worker already runs,
--   with one more clause: a reservation whose attempt died with its edge
--   isolate is settled instead of running forever.
--
-- WHY THE SWEEP BELONGS TO THIS MIGRATION
--   The reserved row is 'running' from the moment it is written until the
--   handler settles it. If the isolate dies in between -- a deploy, a cold
--   start, a crash -- nothing ever settles that row: it stays 'running'
--   forever. Two such leftovers fill the own-account concurrency cap
--   (BYO_CONCURRENT_JOBS = 2 in
--   supabase/functions/_shared/higgsfield-rate-limit.ts), and the user's own
--   account can then not generate at all.
--
--   The sweep is the only thing that still runs when the edge function does
--   not, so it is where a dead attempt has to be settled. The reservation
--   row is identified by the marker the reservation writes in its params
--   (byo_sync_reservation) and NOT by params.worker: a worker row is a
--   different kind of attempt, and the worker clauses keep owning it.
--
--   A swept reservation is failed with the error code 'ai_outcome_unknown',
--   the code the handler writes when the provider did not confirm the
--   result: the attempt may have been billed, and nobody may read it as a
--   definite failure. The request id stays spent -- the unique index still
--   owns it -- so a retry has to use a new id.
--
-- RLS AND GRANTS
--   ai_generation_jobs keeps the RLS it has; this migration adds no column
--   and no policy. The new function is service_role only, like
--   enqueue_ai_image_job_by_request.
--
-- IDEMPOTENT, NO BEGIN/COMMIT:
--   supabase/tests/ai_image_byo_sync_reservation.sql applies this file twice
--   inside one transaction. APPLY AS supabase_admin: a REVOKE issued by a
--   non-owner is only a WARNING that changes nothing.
--
-- DEPLOY ORDER: after 20261206160400, whose partial unique index the
-- reservation relies on. Safe with the old generate-image handler: nothing
-- calls the new function yet. The sweep replacement is safe with the old
-- worker as well: its worker clauses are the ones of 20261107120000, body
-- for body.
--
-- ROLLBACK (only once the new generate-image handler is gone):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP FUNCTION IF EXISTS public.reserve_ai_image_byo_request(uuid, text, jsonb, text);
--   -- restore the sweep: the body of public.sweep_ai_image_jobs() of
--   -- 20261107120000_ai_image_jobs_worker.sql (without clause (f)).
--   COMMIT;
-- =========================================================================

-- ---------------------------------------------------------------------------
-- 1. The reservation.
--
--    ONE insert, BEFORE the provider is called. The partial unique index of
--    20261206160400 decides the race: the first attempt inserts the 'running'
--    job and owns the request id, a concurrent attempt conflicts, inserts
--    nothing and is answered with the job of the first attempt.
--
--    The 'running' status is the truth while the provider call is in flight:
--    the attempt exists and is not finished. The handler settles the same row
--    when it ends, so nothing is ever inserted twice for one request id.
--
--    A request id that is too short is refused here, exactly like the column
--    refuses it: the reservation must not be able to write a row the plain
--    insert path could not write.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reserve_ai_image_byo_request(
  p_user_id uuid,
  p_model_id text,
  p_params jsonb,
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
    RAISE EXCEPTION 'reserve_ai_image_byo_request: user and params object are required' USING ERRCODE = '22023';
  END IF;
  IF p_request_id IS NULL OR length(p_request_id) NOT BETWEEN 8 AND 100 THEN
    RAISE EXCEPTION 'reserve_ai_image_byo_request: bad request id' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.ai_generation_jobs
    (user_id, provider, model_id, modality, credential_source, status, params, request_id)
  VALUES (p_user_id, 'higgsfield', COALESCE(NULLIF(p_model_id, ''), 'auto'), 'image',
          'byo', 'running',
          p_params || jsonb_build_object('byo_sync_reservation', true),
          p_request_id)
  ON CONFLICT (user_id, request_id) WHERE modality = 'image' AND request_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    -- The replay: the job of the first attempt, untouched. The caller must
    -- not call the provider — the request id is already spent.
    SELECT j.id INTO v_id FROM public.ai_generation_jobs j
     WHERE j.user_id = p_user_id AND j.request_id = p_request_id AND j.modality = 'image';
    RETURN jsonb_build_object('outcome', 'replayed', 'job_id', v_id);
  END IF;

  RETURN jsonb_build_object('outcome', 'reserved', 'job_id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_ai_image_byo_request(uuid, text, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_ai_image_byo_request(uuid, text, jsonb, text) TO service_role;

COMMENT ON FUNCTION public.reserve_ai_image_byo_request(uuid, text, jsonb, text) IS
  'Reserves the client id of an own-account image attempt BEFORE the provider is called. The first attempt gets a running job row; a concurrent attempt with the same (user_id, request_id) is answered with the job of the first one and must not call the provider.';

-- ---------------------------------------------------------------------------
-- 2. The sweep, with one more clause.
--
--    The body below is the body of public.sweep_ai_image_jobs() of
--    20261107120000_ai_image_jobs_worker.sql, unchanged, plus clause (f).
--    Every worker clause is kept: this function settles the jobs of the
--    worker, and a worker row that stopped mid-flight is still the
--    worker's business.
--
--    Clause (f) settles a reservation whose attempt died with its isolate.
--    It finds that row by the marker the reservation writes in its params
--    (byo_sync_reservation), never by params.worker: a worker row never
--    carries the marker, so the worker clauses keep owning the worker rows
--    and this one owns the reservations.
--
--    Ten minutes is the age at which an attempt is treated as dead. It is
--    well past the slowest provider answer, and it is the window in which
--    the row still blocks the own-account concurrency cap.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sweep_ai_image_jobs()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- (e) Orphans: a queued or running worker row with no payload can never run. enqueue_ai_image_job
  -- makes this impossible; this keeps a hand-written or legacy row from lingering.
  UPDATE public.ai_generation_jobs j
     SET status = 'failed', error = 'Image generation could not be started. Please try again.',
         params = j.params || jsonb_build_object('error_code', 'ai_payload_missing'), claim_token = NULL, updated_at = now()
   WHERE j.modality = 'image' AND j.params->>'worker' = 'true' AND j.status IN ('queued', 'running')
     AND NOT EXISTS (SELECT 1 FROM public.ai_image_job_payloads p WHERE p.job_id = j.id);

  -- (a) Dispatched, lease expired: indeterminate. Fail, never re-run, never release.
  WITH done AS (
    UPDATE public.ai_generation_jobs
       SET status = 'failed', error = 'The generation was interrupted before it finished. Please try again.',
           params = params || jsonb_build_object('error_code', 'ai_interrupted'), claim_token = NULL, updated_at = now()
     WHERE modality = 'image' AND params->>'worker' = 'true'
       AND status = 'running' AND dispatched_at IS NOT NULL AND claimed_at < now() - interval '3 minutes'
    RETURNING id)
  UPDATE public.ai_image_job_payloads SET reference_images = '[]'::jsonb WHERE job_id IN (SELECT id FROM done);

  -- (b) Never dispatched, out of attempts or total lifetime spent. The absolute
  -- bound also covers delayed reclaims and a worker that never comes back.
  -- Queue 5 min + 3 attempts * 3 min lease = 14 min; the watcher allows 16 min.
  -- Keep src/lib/aiGenerationJobWatcher.ts in sync with this policy.
  WITH done AS (
    UPDATE public.ai_generation_jobs
       SET status = 'failed', error = 'Image generation could not be started. Please try again.',
           params = params || jsonb_build_object('error_code', 'ai_attempts_exhausted'), claim_token = NULL, updated_at = now()
     WHERE modality = 'image' AND params->>'worker' = 'true'
       AND status = 'running' AND dispatched_at IS NULL
       AND ((claimed_at < now() - interval '3 minutes' AND attempts >= 3)
            OR created_at < now() - interval '14 minutes')
    RETURNING id)
  UPDATE public.ai_image_job_payloads SET reference_images = '[]'::jsonb WHERE job_id IN (SELECT id FROM done);

  -- (c) Queued too long (worker down). Nothing was reserved.
  WITH done AS (
    UPDATE public.ai_generation_jobs
       SET status = 'timeout', error = 'Image generation did not start in time. Please try again.',
           params = params || jsonb_build_object('error_code', 'ai_queue_timeout'), updated_at = now()
     WHERE modality = 'image' AND params->>'worker' = 'true'
       AND status = 'queued' AND created_at < now() - interval '5 minutes'
    RETURNING id)
  UPDATE public.ai_image_job_payloads SET reference_images = '[]'::jsonb WHERE job_id IN (SELECT id FROM done);

  -- (f) A sync own-account reservation whose attempt died with its isolate.
  -- The marker is what the reservation writes, so this clause never touches a
  -- worker row. The outcome is unknown, not definite: the provider may have
  -- billed the user, so the row is failed with 'ai_outcome_unknown', the same
  -- code the handler writes when the provider did not confirm the result.
  -- The request id stays spent, so a retry has to use a new one.
  UPDATE public.ai_generation_jobs j
     SET status = 'failed', error = 'The image provider did not confirm the result. Please try again.',
         params = j.params || jsonb_build_object('error_code', 'ai_outcome_unknown'),
         claim_token = NULL, updated_at = now()
   WHERE j.modality = 'image' AND j.status = 'running'
     AND j.params->>'byo_sync_reservation' = 'true'
     AND j.created_at < now() - interval '10 minutes';

END;
$$;

REVOKE ALL ON FUNCTION public.sweep_ai_image_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_ai_image_jobs() TO service_role;

COMMENT ON FUNCTION public.sweep_ai_image_jobs() IS
  'Settles the image jobs that can never finish: the worker rows (no payload, expired lease, attempts exhausted, queue timeout) and a sync own-account reservation whose attempt died with its edge isolate (failed with ai_outcome_unknown after 10 minutes).';
