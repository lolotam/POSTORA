-- ============================================================================
-- supabase/tests/ai_image_byo_sync_reservation.sql
-- The own-account request id is RESERVED before the provider is called, and
-- the reserved row is settled instead of a second insert
-- (migration 20261207120000_ai_image_byo_sync_reservation.sql).
-- One transaction, labelled ASSERTs, ROLLBACK, sentinel last.
--
--   S1  the migration applies twice and leaves the shape it promises
--   S2  the first reservation reserves ONE job; a replay answers the same job
--       and creates nothing
--   S3  the key is per user, and a bad request id is refused
--   S4  the reserved row is settled in place, and the unique index is what
--       keeps a second row from ever existing for the same id
--   S5  the surface: service_role only, the browser may not reserve, and the
--       reservation never touches the Free trial
-- ============================================================================
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

BEGIN;

-- The harness applied this migration before the suite; applying it twice
-- here proves it is idempotent.
\ir ../migrations/20261207120000_ai_image_byo_sync_reservation.sql
\ir ../migrations/20261207120000_ai_image_byo_sync_reservation.sql

INSERT INTO auth.users (id, email) VALUES
  ('a2b40000-0000-4000-8000-000000000001', 'aibr-user-a@example.invalid'),
  ('a2b40000-0000-4000-8000-000000000002', 'aibr-user-b@example.invalid');

-- =========================================================================
-- S1  structure after two applications
-- =========================================================================
DO $s1$
BEGIN
  ASSERT (SELECT count(*) FROM pg_proc
           WHERE oid = 'public.reserve_ai_image_byo_request(uuid, text, jsonb, text)'::regprocedure) = 1,
    'S1 the reservation function exists';
  ASSERT (SELECT prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc
           WHERE oid = 'public.reserve_ai_image_byo_request(uuid, text, jsonb, text)'::regprocedure),
    'S1 it is SECURITY DEFINER with a pinned search_path';
  ASSERT (SELECT count(*) FROM pg_indexes
           WHERE schemaname = 'public' AND indexname = 'ai_generation_jobs_image_request_id_uniq') = 1,
    'S1 the unique index it relies on exists';
  ASSERT (SELECT indisunique AND indpred IS NOT NULL
            FROM pg_index WHERE indexrelid = 'public.ai_generation_jobs_image_request_id_uniq'::regclass),
    'S1 and it is a unique partial index';
END
$s1$;

-- =========================================================================
-- S2  the first reservation reserves ONE job; a replay answers the same job
-- =========================================================================
DO $s2$
DECLARE
  u uuid := 'a2b40000-0000-4000-8000-000000000001';
  first jsonb;
  second jsonb;
  jobs integer;
  j uuid;
BEGIN
  first := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-abcdefgh');
  ASSERT first ->> 'outcome' = 'reserved', 'S2 the first attempt is reserved';
  ASSERT (first ->> 'job_id') IS NOT NULL, 'S2 and it answers the job id';
  j := (first ->> 'job_id')::uuid;

  -- The row exists BEFORE the provider is called: it is the reservation.
  SELECT count(*) INTO jobs FROM public.ai_generation_jobs
   WHERE id = j AND user_id = u AND modality = 'image';
  ASSERT jobs = 1, 'S2 the reserved job exists';
  ASSERT (SELECT status FROM public.ai_generation_jobs WHERE id = j) = 'running',
    'S2 the reserved job is running';
  ASSERT (SELECT credential_source FROM public.ai_generation_jobs WHERE id = j) = 'byo',
    'S2 the reserved job is an own-account job';
  ASSERT (SELECT request_id FROM public.ai_generation_jobs WHERE id = j) = 'req-abcdefgh',
    'S2 and it carries the request id';
  ASSERT (SELECT params ->> 'prompt' FROM public.ai_generation_jobs WHERE id = j) = 'a cat',
    'S2 and the params of the attempt';

  second := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-abcdefgh');
  ASSERT second ->> 'outcome' = 'replayed', 'S2 the second attempt is a replay';
  ASSERT second ->> 'job_id' = first ->> 'job_id', 'S2 and it answers the job of the first attempt';

  SELECT count(*) INTO jobs FROM public.ai_generation_jobs
   WHERE user_id = u AND request_id = 'req-abcdefgh' AND modality = 'image';
  ASSERT jobs = 1, 'S2 and no second job was created';
END
$s2$;

-- =========================================================================
-- S3  the key is per user; a bad request id is refused
-- =========================================================================
DO $s3$
DECLARE
  a uuid := 'a2b40000-0000-4000-8000-000000000001';
  b uuid := 'a2b40000-0000-4000-8000-000000000002';
  other jsonb;
  failures integer := 0;
BEGIN
  -- Another user with the same request id gets a reservation of their own.
  other := public.reserve_ai_image_byo_request(
    b, 'my-model', '{"prompt":"a cat"}'::jsonb, 'req-abcdefgh');
  ASSERT other ->> 'outcome' = 'reserved', 'S3 the same id for another user is not a replay';
  ASSERT (SELECT count(*) FROM public.ai_generation_jobs
           WHERE user_id = b AND request_id = 'req-abcdefgh') = 1,
    'S3 and it is that user''s own job';

  -- A request id that is too short is refused: the reservation must not be
  -- able to write a row the column would refuse.
  BEGIN
    PERFORM public.reserve_ai_image_byo_request(a, 'my-model', '{"prompt":"a cat"}'::jsonb, 'short');
  EXCEPTION WHEN invalid_parameter_value THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S3 a bad request id is refused';

  -- No request id: there is nothing to reserve, so the call is refused
  -- rather than silently reserving something.
  failures := 0;
  BEGIN
    PERFORM public.reserve_ai_image_byo_request(a, 'my-model', '{"prompt":"a cat"}'::jsonb, NULL);
  EXCEPTION WHEN invalid_parameter_value THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S3 a missing request id is refused';

  -- The params must be an object.
  failures = 0;
  BEGIN
    PERFORM public.reserve_ai_image_byo_request(a, 'my-model', '[]'::jsonb, 'req-abcdefgh');
  EXCEPTION WHEN invalid_parameter_value THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S3 params that are not an object are refused';
END
$s3$;

-- =========================================================================
-- S4  the reserved row is settled in place, and the unique index keeps a
--      second row from ever existing for the same id
-- =========================================================================
DO $s4$
DECLARE
  u uuid := 'a2b40000-0000-4000-8000-000000000001';
  res jsonb;
  j uuid;
  jobs integer;
  failures integer := 0;
BEGIN
  res := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-settle-01');
  j := (res ->> 'job_id')::uuid;

  -- The completion settles the reserved row: no second insert.
  UPDATE public.ai_generation_jobs
     SET status = 'succeeded', result_url = 'https://cdn.higgsfield.ai/generated.png',
         updated_at = now()
   WHERE id = j;
  ASSERT (SELECT status FROM public.ai_generation_jobs WHERE id = j) = 'succeeded',
    'S4 the reserved row carries the result';
  ASSERT (SELECT result_url FROM public.ai_generation_jobs WHERE id = j)
           = 'https://cdn.higgsfield.ai/generated.png',
    'S4 and the image url';
  SELECT count(*) INTO jobs FROM public.ai_generation_jobs
   WHERE user_id = u AND request_id = 'req-settle-01' AND modality = 'image';
  ASSERT jobs = 1, 'S4 and no second row was created for the id';

  -- The index is what used to bite AFTER a paid call: a second insert for
  -- the same id is refused by the database itself.
  BEGIN
    INSERT INTO public.ai_generation_jobs
      (user_id, provider, model_id, modality, credential_source, status, request_id)
    VALUES (u, 'higgsfield', 'my-model', 'image', 'byo', 'succeeded', 'req-settle-01');
  EXCEPTION WHEN unique_violation THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S4 a second row for the same id is refused by the unique index';

  -- And the reservation still answers the job of the first attempt.
  res := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-settle-01');
  ASSERT res ->> 'outcome' = 'replayed', 'S4 the settled id is a replay';
  ASSERT res ->> 'job_id' = j::text, 'S4 and it is the job that was settled';

  -- A failure settles the same row, with the error code in its params.
  res := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-failed-01');
  j := (res ->> 'job_id')::uuid;
  UPDATE public.ai_generation_jobs
     SET status = 'failed', error = 'The image provider did not confirm the result.',
         params = params || '{"error_code":"ai_outcome_unknown"}'::jsonb
   WHERE id = j;
  ASSERT (SELECT status FROM public.ai_generation_jobs WHERE id = j) = 'failed',
    'S4 a failed attempt settles the reserved row';
  ASSERT (SELECT params ->> 'error_code' FROM public.ai_generation_jobs WHERE id = j)
           = 'ai_outcome_unknown',
    'S4 with the error code';
END
$s4$;

-- =========================================================================
-- S5  the surface: service_role only, and the trial is untouched
-- =========================================================================
DO $s5$
DECLARE
  u uuid := 'a2b40000-0000-4000-8000-000000000001';
  res jsonb;
  j uuid;
BEGIN
  ASSERT has_function_privilege('service_role', 'public.reserve_ai_image_byo_request(uuid, text, jsonb, text)', 'EXECUTE'),
    'S5 service_role may call it';
  ASSERT NOT has_function_privilege('authenticated', 'public.reserve_ai_image_byo_request(uuid, text, jsonb, text)', 'EXECUTE'),
    'S5 authenticated may not';
  ASSERT NOT has_function_privilege('anon', 'public.reserve_ai_image_byo_request(uuid, text, jsonb, text)', 'EXECUTE'),
    'S5 anon may not';

  -- Only the service role creates job rows, so the browser cannot reserve a
  -- request id of somebody else and block their own attempt.
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' AND cmd = 'INSERT'),
    'S5 the browser may not insert a job row';

  -- The own account is paid by the user: the reservation never charges the
  -- Free trial and never creates an admission.
  res := public.reserve_ai_image_byo_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, 'req-trial-01');
  j := (res ->> 'job_id')::uuid;
  ASSERT (SELECT count(*) FROM public.ai_image_admissions WHERE job_id = j) = 0,
    'S5 the reservation creates no admission';
  ASSERT (SELECT count(*) FROM public.ai_image_trial_usage WHERE user_id = u) = 0,
    'S5 and it never charges the Free trial';
END
$s5$;

ROLLBACK;
\echo '=== ai_image_byo_sync_reservation: ALL CHECKS PASSED ==='
