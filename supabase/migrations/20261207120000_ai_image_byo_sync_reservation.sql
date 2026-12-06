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
-- calls the new function yet.
--
-- ROLLBACK (only once the new generate-image handler is gone):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP FUNCTION IF EXISTS public.reserve_ai_image_byo_request(uuid, text, jsonb, text);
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
          'byo', 'running', p_params, p_request_id)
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
