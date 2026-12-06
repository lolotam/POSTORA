-- ============================================================================
-- supabase/tests/ai_image_byo_request_dedup.sql
-- Own-account request de-duplication, and the refund of a trial unit for an
-- own-account image with an unknown outcome
-- (migration 20261206160400_ai_image_byo_request_dedup.sql).
-- One transaction, labelled ASSERTs, ROLLBACK, sentinel last.
--
--   S1  the migration applies twice and leaves the shape it promises
--   S2  a request id queues ONE job; a replay answers the same job
--   S3  the key is per user, a request without an id is never de-duplicated,
--       and a bad request id is refused
--   S4  the new function is service_role only, and the browser cannot write
--       the request id
--   S5  an untagged own-account image with an unknown outcome gives the Free
--       trial unit back (Postora paid nothing for that image)
-- ============================================================================
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

BEGIN;

-- Migration A is applied by the harness before any suite; E is applied twice here.
\ir ../migrations/20261206160400_ai_image_byo_request_dedup.sql
\ir ../migrations/20261206160400_ai_image_byo_request_dedup.sql

INSERT INTO auth.users (id, email) VALUES
  ('a2b30000-0000-4000-8000-000000000001', 'aibd-user-a@example.invalid'),
  ('a2b30000-0000-4000-8000-000000000002', 'aibd-user-b@example.invalid');

-- ===========================================================================
-- S1  structure after two applications
-- ===========================================================================
DO $s1$
DECLARE
  v_columns text[];
BEGIN
  ASSERT (SELECT count(*) FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'ai_generation_jobs' AND column_name = 'request_id') = 1,
    'S1 the request id column exists';
  ASSERT (SELECT count(*) FROM pg_indexes
           WHERE schemaname = 'public' AND indexname = 'ai_generation_jobs_image_request_id_uniq') = 1,
    'S1 the unique index exists';

  SELECT array_agg(a.attname ORDER BY k.ord) INTO v_columns
    FROM pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
   WHERE i.indexrelid = 'public.ai_generation_jobs_image_request_id_uniq'::regclass;
  ASSERT v_columns = ARRAY['user_id', 'request_id'], 'S1 the index is on (user_id, request_id)';
  ASSERT (SELECT indisunique AND indpred IS NOT NULL
            FROM pg_index WHERE indexrelid = 'public.ai_generation_jobs_image_request_id_uniq'::regclass),
    'S1 and it is a unique partial index';
  ASSERT (SELECT count(*) FROM pg_proc
           WHERE oid = 'public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text)'::regprocedure) = 1,
    'S1 the queueing function exists';

  -- The column accepts NULL and a valid id, and refuses a too short one.
  ASSERT (SELECT count(*) FROM pg_constraint
           WHERE conname = 'ai_generation_jobs_request_id_length'
             AND conrelid = 'public.ai_generation_jobs'::regclass) = 1,
    'S1 the length constraint exists';
END
$s1$;

-- ===========================================================================
-- S2  a request id queues ONE job; a replay answers the same job
-- ===========================================================================
DO $s2$
DECLARE
  u uuid := 'a2b30000-0000-4000-8000-000000000001';
  first jsonb;
  second jsonb;
  jobs integer;
  payloads integer;
BEGIN
  first := public.enqueue_ai_image_job_by_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, '[]'::jsonb, 'req-abcdefgh');
  ASSERT first ->> 'outcome' = 'queued', 'S2 the first attempt is queued';
  ASSERT (first ->> 'job_id') IS NOT NULL, 'S2 and it answers the job id';

  second := public.enqueue_ai_image_job_by_request(
    u, 'my-model', '{"prompt":"a cat","image_source":"byo"}'::jsonb, '[]'::jsonb, 'req-abcdefgh');
  ASSERT second ->> 'outcome' = 'replayed', 'S2 the replay is a replay';
  ASSERT second ->> 'job_id' = first ->> 'job_id', 'S2 and it answers the job of the first attempt';

  SELECT count(*) INTO jobs FROM public.ai_generation_jobs
   WHERE user_id = u AND request_id = 'req-abcdefgh' AND modality = 'image';
  ASSERT jobs = 1, 'S2 and no second job was created';

  SELECT count(*) INTO payloads FROM public.ai_image_job_payloads
   WHERE job_id = (first ->> 'job_id')::uuid;
  ASSERT payloads = 1, 'S2 the payload row was written once';

  ASSERT (SELECT credential_source FROM public.ai_generation_jobs WHERE id = (first ->> 'job_id')::uuid) = 'byo',
    'S2 the own-account job is recorded as byo';
END
$s2$;

-- ===========================================================================
-- S3  the key is per user; no id means no de-duplication
-- ===========================================================================
DO $s3$
DECLARE
  a uuid := 'a2b30000-0000-4000-8000-000000000001';
  b uuid := 'a2b30000-0000-4000-8000-000000000002';
  other jsonb;
  failures integer := 0;
BEGIN
  -- Another user with the same request id gets a job of their own.
  other := public.enqueue_ai_image_job_by_request(
    b, 'my-model', '{"prompt":"a cat"}'::jsonb, '[]'::jsonb, 'req-abcdefgh');
  ASSERT other ->> 'outcome' = 'queued', 'S3 the same id for another user is not a replay';
  ASSERT (SELECT count(*) FROM public.ai_generation_jobs
           WHERE user_id = b AND request_id = 'req-abcdefgh') = 1,
    'S3 and it is that user''s own job';

  -- No request id: every call is a new job.
  PERFORM public.enqueue_ai_image_job_by_request(a, 'my-model', '{"prompt":"a cat"}'::jsonb, '[]'::jsonb, NULL);
  PERFORM public.enqueue_ai_image_job_by_request(a, 'my-model', '{"prompt":"a cat"}'::jsonb, '[]'::jsonb, NULL);
  ASSERT (SELECT count(*) FROM public.ai_generation_jobs
           WHERE user_id = a AND request_id IS NULL) = 2,
    'S3 a request without an id is never de-duplicated';

  -- A request id that is too short is refused, and the column refuses it too.
  BEGIN
    PERFORM public.enqueue_ai_image_job_by_request(a, 'my-model', '{"prompt":"a cat"}'::jsonb, '[]'::jsonb, 'short');
  EXCEPTION WHEN invalid_parameter_value THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S3 a bad request id is refused';

  failures := 0;
  BEGIN
    INSERT INTO public.ai_generation_jobs (user_id, provider, model_id, modality, credential_source, status, request_id)
    VALUES (a, 'postora', 'my-model', 'image', 'byo', 'queued', 'short');
  EXCEPTION WHEN check_violation THEN failures := failures + 1; END;
  ASSERT failures = 1, 'S3 and the column refuses it too';
END
$s3$;

-- ===========================================================================
-- S4  the surface: service_role only
-- ===========================================================================
DO $s4$
BEGIN
  ASSERT has_function_privilege('service_role', 'public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text)', 'EXECUTE'),
    'S4 service_role may call it';
  ASSERT NOT has_function_privilege('authenticated', 'public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text)', 'EXECUTE'),
    'S4 authenticated may not';
  ASSERT NOT has_function_privilege('anon', 'public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text)', 'EXECUTE'),
    'S4 anon may not';
  ASSERT (SELECT prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc
           WHERE oid = 'public.enqueue_ai_image_job_by_request(uuid, text, jsonb, jsonb, text)'::regprocedure),
    'S4 it is SECURITY DEFINER with a pinned search_path';
  -- The column carries no privilege of its own: the table's grants are
  -- unchanged by this migration (the column inherits them), and RLS is what
  -- closes the table to the browser.
  ASSERT has_column_privilege('authenticated', 'public.ai_generation_jobs', 'request_id', 'INSERT')
       = has_table_privilege('authenticated', 'public.ai_generation_jobs', 'INSERT'),
    'S4 the column adds no privilege of its own';
  ASSERT has_column_privilege('anon', 'public.ai_generation_jobs', 'request_id', 'INSERT,UPDATE')
       = has_table_privilege('anon', 'public.ai_generation_jobs', 'INSERT,UPDATE'),
    'S4 and neither does anon';
  -- Only the service role creates job rows, so the browser cannot write the
  -- request id of somebody else's job and block their own attempt.
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = 'ai_generation_jobs' AND cmd = 'INSERT'),
    'S4 the browser may not insert a job row';
END
$s4$;

-- ===========================================================================
-- S5  an untagged own-account image with an unknown outcome refunds the trial
-- ===========================================================================
DO $s5$
DECLARE
  u uuid := 'a2b30000-0000-4000-8000-000000000001';
  adm jsonb;
  j uuid;
  tok uuid := gen_random_uuid();
  used integer;
BEGIN
  adm := public.admit_ai_image_request(
    u, 'req-trial-01', true, 'my-model', '{"prompt":"a cat"}'::jsonb, '[]'::jsonb);
  ASSERT adm ->> 'outcome' = 'admitted', 'S5 the request is admitted';
  j := (adm ->> 'job_id')::uuid;
  ASSERT (SELECT images_used FROM public.ai_image_trial_usage WHERE user_id = u) = 1,
    'S5 and the trial unit was charged';

  UPDATE public.ai_generation_jobs
     SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1
   WHERE id = j;

  -- The worker finishes the job on the caller's OWN account, and the provider
  -- never confirmed the result.
  PERFORM public.complete_ai_image_job(
    j, tok, 'failed', NULL, NULL, 'The image provider did not confirm the result.',
    NULL, NULL, 'byo', '{"error_code":"ai_outcome_unknown"}'::jsonb);

  SELECT images_used INTO used FROM public.ai_image_trial_usage WHERE user_id = u;
  ASSERT used = 0, 'S5 an own-account image with an unknown outcome gives the trial unit back';
  ASSERT (SELECT state FROM public.ai_image_admissions WHERE job_id = j) = 'refunded',
    'S5 and the admission is refunded';
END
$s5$;

ROLLBACK;
\echo '=== ai_image_byo_request_dedup: ALL CHECKS PASSED ==='
