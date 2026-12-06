-- ============================================================================
-- supabase/tests/ai_image_source_settings.sql
-- AI image source settings and the own-account model cache
-- (migration 20261206120200_ai_image_source_settings.sql).
-- One transaction, labelled ASSERTs, ROLLBACK, sentinel last.
--
--   S1  the migration applies twice
--   S2  the owner reads, inserts, updates and deletes their own row
--   S3  another user cannot see, update or delete it, cannot insert a row for
--       it, and cannot hand a row of their own to it; a user cannot insert for
--       someone else; anon has no access at all
--   S4  the CHECK constraints refuse an unknown source, a missing source and a
--       model id over 200 characters (a NULL model id is fine)
--   S5  the model cache is closed to every browser role and open to the
--       service role
--   S6  enqueue_ai_image_job records 'byo' only for image_source = 'byo'; every
--       other job, tagged or not, is written exactly as before; its grants,
--       definer flag and search_path are unchanged; bad arguments still refuse
--   S7  an own-account job never creates an admission and never touches the
--       Free trial counter, even when it ends (the job-end trigger of
--       Migration A finds nothing to settle)
-- ============================================================================
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

BEGIN;

-- Migration A is applied by the harness before any suite; C is applied twice here.
\ir ../migrations/20261206120200_ai_image_source_settings.sql
\ir ../migrations/20261206120200_ai_image_source_settings.sql

INSERT INTO auth.users (id, email) VALUES
  ('a2a20000-0000-4000-8000-000000000001', 'ais-user-a@example.invalid'),
  ('a2a20000-0000-4000-8000-000000000002', 'ais-user-b@example.invalid'),
  ('a2a20000-0000-4000-8000-000000000003', 'ais-user-c@example.invalid');

-- ===========================================================================
-- S1  structure after two applications
-- ===========================================================================
DO $s1$
BEGIN
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ai_image_user_settings'::regclass), 'S1 settings RLS on';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.higgsfield_user_model_cache'::regclass), 'S1 cache RLS on';
  ASSERT (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_image_user_settings') = 4,
    'S1 four policies on the settings table, no more after a second application';
  ASSERT (SELECT array_agg(DISTINCT cmd ORDER BY cmd) FROM pg_policies
           WHERE schemaname = 'public' AND tablename = 'ai_image_user_settings')
         = ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE'], 'S1 one policy per command';
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ai_image_user_settings'
                      AND roles <> ARRAY['authenticated']::name[]), 'S1 the settings policies apply to authenticated only';
  ASSERT (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'higgsfield_user_model_cache') = 1,
    'S1 one explicit deny policy on the cache';
  ASSERT (SELECT qual = 'false' AND with_check = 'false' AND roles @> ARRAY['anon', 'authenticated']::name[]
            FROM pg_policies WHERE schemaname = 'public' AND tablename = 'higgsfield_user_model_cache'),
    'S1 the cache policy denies anon and authenticated';
  ASSERT (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.ai_image_user_settings'::regclass
             AND tgname = 'update_ai_image_user_settings_updated_at' AND NOT tgisinternal) = 1, 'S1 updated_at trigger once';
  ASSERT has_table_privilege('authenticated', 'public.ai_image_user_settings', 'SELECT')
     AND has_table_privilege('authenticated', 'public.ai_image_user_settings', 'INSERT')
     AND has_table_privilege('authenticated', 'public.ai_image_user_settings', 'UPDATE')
     AND has_table_privilege('authenticated', 'public.ai_image_user_settings', 'DELETE'), 'S1 authenticated has the four grants';
  ASSERT NOT has_table_privilege('anon', 'public.ai_image_user_settings', 'SELECT,INSERT,UPDATE,DELETE'), 'S1 anon has none';
  ASSERT NOT has_table_privilege('authenticated', 'public.ai_image_user_settings', 'TRUNCATE')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_user_settings', 'REFERENCES')
     AND NOT has_table_privilege('authenticated', 'public.ai_image_user_settings', 'TRIGGER'), 'S1 nothing beyond the four grants';
  ASSERT NOT has_table_privilege('anon', 'public.higgsfield_user_model_cache', 'SELECT,INSERT,UPDATE,DELETE')
     AND NOT has_table_privilege('authenticated', 'public.higgsfield_user_model_cache', 'SELECT,INSERT,UPDATE,DELETE'),
    'S1 the cache has no browser grant';
  ASSERT has_table_privilege('service_role', 'public.higgsfield_user_model_cache', 'SELECT')
     AND has_table_privilege('service_role', 'public.higgsfield_user_model_cache', 'INSERT'), 'S1 service_role keeps the cache';
END
$s1$;

-- ===========================================================================
-- S4  CHECK constraints (as the table owner, so RLS cannot be the reason)
-- ===========================================================================
DO $s4$
DECLARE
  failures integer := 0;
BEGIN
  BEGIN
    INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000003', 'other');
  EXCEPTION WHEN check_violation THEN failures := failures + 1; END;
  BEGIN
    INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000003', 'BYO');
  EXCEPTION WHEN check_violation THEN failures := failures + 1; END;
  BEGIN
    INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000003', NULL);
  EXCEPTION WHEN not_null_violation THEN failures := failures + 1; END;
  BEGIN
    INSERT INTO public.ai_image_user_settings (user_id, image_source, byo_model_id)
    VALUES ('a2a20000-0000-4000-8000-000000000003', 'byo', repeat('m', 201));
  EXCEPTION WHEN check_violation THEN failures := failures + 1; END;
  ASSERT failures = 4, format('S4 four invalid rows must be refused, got %s', failures);

  INSERT INTO public.ai_image_user_settings (user_id, image_source, byo_model_id)
  VALUES ('a2a20000-0000-4000-8000-000000000003', 'byo', repeat('m', 200));
  UPDATE public.ai_image_user_settings SET byo_model_id = NULL WHERE user_id = 'a2a20000-0000-4000-8000-000000000003';
  ASSERT (SELECT byo_model_id IS NULL AND image_source = 'byo' FROM public.ai_image_user_settings
           WHERE user_id = 'a2a20000-0000-4000-8000-000000000003'), 'S4 200 characters and a NULL model id are both fine';
  DELETE FROM public.ai_image_user_settings WHERE user_id = 'a2a20000-0000-4000-8000-000000000003';
END
$s4$;

-- ===========================================================================
-- S2  the owner (user A)
-- ===========================================================================
SELECT set_config('request.jwt.claims', '{"sub":"a2a20000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a2a20000-0000-4000-8000-000000000001', true);
SET LOCAL ROLE authenticated;
DO $s2$
DECLARE
  n integer;
BEGIN
  ASSERT (SELECT count(*) FROM public.ai_image_user_settings) = 0, 'S2 no row means "not chosen"';
  INSERT INTO public.ai_image_user_settings (user_id, image_source, byo_model_id)
  VALUES ('a2a20000-0000-4000-8000-000000000001', 'byo', 'nano-banana-pro');
  ASSERT (SELECT image_source = 'byo' AND byo_model_id = 'nano-banana-pro' FROM public.ai_image_user_settings
           WHERE user_id = 'a2a20000-0000-4000-8000-000000000001'), 'S2 the owner reads the row back';
  UPDATE public.ai_image_user_settings SET image_source = 'platform', byo_model_id = NULL
   WHERE user_id = 'a2a20000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1 AND (SELECT image_source = 'platform' AND byo_model_id IS NULL FROM public.ai_image_user_settings), 'S2 the owner updates';
  -- an upsert from the browser (what the UI does) works for the owner
  INSERT INTO public.ai_image_user_settings (user_id, image_source, byo_model_id)
  VALUES ('a2a20000-0000-4000-8000-000000000001', 'byo', 'seedream')
  ON CONFLICT (user_id) DO UPDATE SET image_source = EXCLUDED.image_source, byo_model_id = EXCLUDED.byo_model_id;
  ASSERT (SELECT image_source = 'byo' AND byo_model_id = 'seedream' FROM public.ai_image_user_settings), 'S2 the owner upserts';
END
$s2$;
RESET ROLE;

-- ===========================================================================
-- S3  user B against user A's row; user C owns one of their own
-- ===========================================================================
INSERT INTO public.ai_image_user_settings (user_id, image_source)
VALUES ('a2a20000-0000-4000-8000-000000000003', 'platform');

SELECT set_config('request.jwt.claims', '{"sub":"a2a20000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a2a20000-0000-4000-8000-000000000002', true);
SET LOCAL ROLE authenticated;
DO $s3$
DECLARE
  n integer;
  denied integer := 0;
BEGIN
  ASSERT (SELECT count(*) FROM public.ai_image_user_settings) = 0, 'S3 B sees no row at all (not A''s, not C''s)';
  ASSERT (SELECT count(*) FROM public.ai_image_user_settings WHERE user_id = 'a2a20000-0000-4000-8000-000000000001') = 0,
    'S3 B cannot select A''s row even by filtering on it';
  UPDATE public.ai_image_user_settings SET image_source = 'platform' WHERE user_id = 'a2a20000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'S3 B''s update of A''s row touches nothing';
  DELETE FROM public.ai_image_user_settings WHERE user_id = 'a2a20000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'S3 B''s delete of A''s row touches nothing';

  BEGIN
    INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000001', 'platform');
  EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;       -- row-level security violation
  -- B owns a row, then tries to hand it to A
  INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000002', 'platform');
  BEGIN
    UPDATE public.ai_image_user_settings SET user_id = 'a2a20000-0000-4000-8000-000000000001'
     WHERE user_id = 'a2a20000-0000-4000-8000-000000000002';
  EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  ASSERT denied = 2, format('S3 inserting for, or moving a row to, another user must be refused (%s of 2)', denied);
END
$s3$;
RESET ROLE;

DO $s3b$
BEGIN
  ASSERT (SELECT image_source = 'byo' AND byo_model_id = 'seedream' FROM public.ai_image_user_settings
           WHERE user_id = 'a2a20000-0000-4000-8000-000000000001'), 'S3 A''s row is exactly as A left it';
  ASSERT (SELECT count(*) FROM public.ai_image_user_settings) = 3, 'S3 three rows: A, B and C';
END
$s3b$;

-- anon: no JWT, no grant
SELECT set_config('request.jwt.claims', '', true);
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;
DO $s3c$
DECLARE
  denied integer := 0;
BEGIN
  BEGIN PERFORM count(*) FROM public.ai_image_user_settings; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN INSERT INTO public.ai_image_user_settings (user_id, image_source) VALUES ('a2a20000-0000-4000-8000-000000000001', 'platform');
        EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN UPDATE public.ai_image_user_settings SET image_source = 'platform'; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN DELETE FROM public.ai_image_user_settings; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  ASSERT denied = 4, format('S3 anon is refused on all four commands (%s of 4)', denied);
END
$s3c$;
RESET ROLE;

-- ===========================================================================
-- S5  the model cache
-- ===========================================================================
SELECT set_config('request.jwt.claims', '{"sub":"a2a20000-0000-4000-8000-000000000001","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a2a20000-0000-4000-8000-000000000001', true);
SET LOCAL ROLE authenticated;
DO $s5a$
DECLARE
  denied integer := 0;
BEGIN
  BEGIN PERFORM count(*) FROM public.higgsfield_user_model_cache; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN INSERT INTO public.higgsfield_user_model_cache (user_id, models) VALUES ('a2a20000-0000-4000-8000-000000000001', '[]');
        EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN UPDATE public.higgsfield_user_model_cache SET models = '[]'; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  BEGIN DELETE FROM public.higgsfield_user_model_cache; EXCEPTION WHEN insufficient_privilege THEN denied := denied + 1; END;
  ASSERT denied = 4, format('S5 the cache is closed to authenticated (%s of 4)', denied);
END
$s5a$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $s5b$
DECLARE
  denied boolean := false;
BEGIN
  BEGIN PERFORM count(*) FROM public.higgsfield_user_model_cache; EXCEPTION WHEN insufficient_privilege THEN denied := true; END;
  ASSERT denied, 'S5 the cache is closed to anon';
END
$s5b$;
RESET ROLE;

SET LOCAL ROLE service_role;
DO $s5c$
BEGIN
  INSERT INTO public.higgsfield_user_model_cache (user_id, models)
  VALUES ('a2a20000-0000-4000-8000-000000000001', '[{"id":"m1","name":"Model 1","aspectRatios":["1:1"]}]'::jsonb);
  ASSERT (SELECT jsonb_array_length(models) = 1 AND fetched_at IS NOT NULL FROM public.higgsfield_user_model_cache
           WHERE user_id = 'a2a20000-0000-4000-8000-000000000001'), 'S5 the service role writes and reads the cache';
  UPDATE public.higgsfield_user_model_cache SET models = '[]'::jsonb WHERE user_id = 'a2a20000-0000-4000-8000-000000000001';
  DELETE FROM public.higgsfield_user_model_cache WHERE user_id = 'a2a20000-0000-4000-8000-000000000001';
  ASSERT NOT EXISTS (SELECT 1 FROM public.higgsfield_user_model_cache), 'S5 the service role deletes';
END
$s5c$;
RESET ROLE;

-- ===========================================================================
-- S6  enqueue_ai_image_job
-- ===========================================================================
DO $s6$
DECLARE
  u uuid := 'a2a20000-0000-4000-8000-000000000001';
  j uuid;
  denied integer := 0;
BEGIN
  j := public.enqueue_ai_image_job(u, 'higgsfield/model', '{"prompt":"mine","image_source":"byo"}'::jsonb, '[{"url":"x"}]'::jsonb);
  ASSERT (SELECT credential_source = 'byo' AND status = 'queued' AND modality = 'image' AND provider = 'postora'
                 AND model_id = 'higgsfield/model' AND params ->> 'worker' = 'true' AND params ->> 'image_source' = 'byo'
            FROM public.ai_generation_jobs WHERE id = j), 'S6 an own-account job is recorded as byo and keeps its params';
  ASSERT (SELECT jsonb_array_length(reference_images) = 1 FROM public.ai_image_job_payloads WHERE job_id = j),
    'S6 the payload is still written in the same call';

  j := public.enqueue_ai_image_job(u, NULL, '{"prompt":"p","image_source":"platform"}'::jsonb, '[]'::jsonb);
  ASSERT (SELECT credential_source = 'platform' AND model_id = 'auto' FROM public.ai_generation_jobs WHERE id = j),
    'S6 a platform-tagged job is platform with the placeholder model';
  j := public.enqueue_ai_image_job(u, '', '{"prompt":"p"}'::jsonb, NULL);
  ASSERT (SELECT credential_source = 'platform' AND model_id = 'auto' AND params ->> 'worker' = 'true' FROM public.ai_generation_jobs WHERE id = j),
    'S6 an untagged job is exactly what it was before this migration';
  ASSERT (SELECT reference_images = '[]'::jsonb FROM public.ai_image_job_payloads WHERE job_id = j), 'S6 NULL references become []';
  j := public.enqueue_ai_image_job(u, NULL, '{"prompt":"p","image_source":"BYO"}'::jsonb, '[]'::jsonb);
  ASSERT (SELECT credential_source = 'platform' FROM public.ai_generation_jobs WHERE id = j), 'S6 only the exact value byo counts';
  j := public.enqueue_ai_image_job(u, NULL, '{"prompt":"p","image_source":null}'::jsonb, '[]'::jsonb);
  ASSERT (SELECT credential_source = 'platform' FROM public.ai_generation_jobs WHERE id = j), 'S6 a JSON null source is platform';
  j := public.enqueue_ai_image_job(u, NULL, '{"prompt":"p","image_source":{"x":1}}'::jsonb, '[]'::jsonb);
  ASSERT (SELECT credential_source = 'platform' FROM public.ai_generation_jobs WHERE id = j), 'S6 a non-string source is platform';

  -- unchanged argument checks
  BEGIN PERFORM public.enqueue_ai_image_job(NULL, NULL, '{"prompt":"p"}'::jsonb, '[]'::jsonb);
        EXCEPTION WHEN invalid_parameter_value THEN denied := denied + 1; END;
  BEGIN PERFORM public.enqueue_ai_image_job(u, NULL, NULL, '[]'::jsonb);
        EXCEPTION WHEN invalid_parameter_value THEN denied := denied + 1; END;
  BEGIN PERFORM public.enqueue_ai_image_job(u, NULL, '[]'::jsonb, '[]'::jsonb);
        EXCEPTION WHEN invalid_parameter_value THEN denied := denied + 1; END;
  ASSERT denied = 3, format('S6 bad arguments still raise 22023 (%s of 3)', denied);

  -- grants and hardening preserved
  ASSERT has_function_privilege('service_role', 'public.enqueue_ai_image_job(uuid, text, jsonb, jsonb)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.enqueue_ai_image_job(uuid, text, jsonb, jsonb)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.enqueue_ai_image_job(uuid, text, jsonb, jsonb)', 'EXECUTE'),
    'S6 enqueue is still service_role only';
  ASSERT (SELECT prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp'] FROM pg_proc
           WHERE oid = 'public.enqueue_ai_image_job(uuid, text, jsonb, jsonb)'::regprocedure),
    'S6 enqueue is still SECURITY DEFINER with a pinned search_path';
END
$s6$;

-- ===========================================================================
-- S7  an own-account job is outside the plan limits and the trial
-- ===========================================================================
DO $s7$
DECLARE
  u uuid := 'a2a20000-0000-4000-8000-000000000002';
  j uuid;
  tok uuid := gen_random_uuid();
  ok boolean;
BEGIN
  INSERT INTO public.ai_image_trial_usage (user_id, images_used) VALUES (u, 2);
  j := public.enqueue_ai_image_job(u, 'higgsfield/model', '{"prompt":"mine","image_source":"byo"}'::jsonb, '[]'::jsonb);
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_image_admissions WHERE user_id = u OR job_id = j),
    'S7 enqueueing an own-account job creates no admission';
  ASSERT NOT EXISTS (SELECT 1 FROM public.api_logs WHERE user_id = u AND endpoint = 'generate-image'),
    'S7 and no plan-window log row';
  ASSERT (SELECT images_used FROM public.ai_image_trial_usage WHERE user_id = u) = 2, 'S7 and the trial counter is untouched';

  -- the job ends badly before dispatch: a platform job would be refunded, an own-account job has nothing to refund
  UPDATE public.ai_generation_jobs SET status = 'running', claim_token = tok, claimed_at = now(), attempts = 1 WHERE id = j;
  ok := public.complete_ai_image_job(j, tok, 'failed', NULL, NULL, 'refused', NULL, NULL, 'byo', '{"failure_class":"definite"}'::jsonb);
  ASSERT ok AND (SELECT credential_source = 'byo' FROM public.ai_generation_jobs WHERE id = j), 'S7 the job completed as byo';
  ASSERT (SELECT images_used FROM public.ai_image_trial_usage WHERE user_id = u) = 2, 'S7 ending the job never decrements the trial';
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_image_admissions WHERE user_id = u), 'S7 still no admission after the job ended';
END
$s7$;

ROLLBACK;
\echo '=== ai_image_source_settings: ALL CHECKS PASSED ==='
