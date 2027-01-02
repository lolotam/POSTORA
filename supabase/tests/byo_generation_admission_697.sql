-- #697: run only in the marked disposable harness after migrations.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

DO $$
DECLARE
  rpc regprocedure := 'public.reserve_byo_generation_697(uuid,text,text,jsonb,text,jsonb,uuid,uuid)'::regprocedure;
BEGIN
  IF current_database() !~ '^[a-z][a-z0-9_]*_harness$' OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_database d
    WHERE d.datname = current_database()
      AND pg_catalog.shobj_description(d.oid, 'pg_database')
          ~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$
  ) THEN
    RAISE EXCEPTION 'This suite requires a marked disposable harness database';
  END IF;
  ASSERT has_function_privilege('service_role', rpc, 'EXECUTE')
    AND NOT has_function_privilege('anon', rpc, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', rpc, 'EXECUTE')
    AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = rpc), 'Admission must be service-only invoker';
END $$;

BEGIN;
CREATE TEMP TABLE byo_697_fixture AS
SELECT quota, gen_random_uuid() AS owner
FROM (VALUES ('hourly'), ('concurrent'), ('worker')) AS cases(quota);
INSERT INTO auth.users (id, email)
SELECT owner, 'byo-697-' || owner || '@example.invalid' FROM byo_697_fixture;
INSERT INTO public.ai_generation_jobs (user_id, provider, model_id, modality, credential_source, status)
SELECT owner, 'higgsfield', 'fixture-model', 'video', 'byo',
       CASE WHEN quota = 'concurrent' OR (quota = 'worker' AND n = 9) THEN 'running' ELSE 'succeeded' END
FROM byo_697_fixture CROSS JOIN LATERAL generate_series(1, CASE WHEN quota = 'concurrent' THEN 1 ELSE 9 END) n;
COMMIT;

BEGIN ISOLATION LEVEL READ COMMITTED;
DO $$
DECLARE
  f record;
  dsn text := format('dbname=%s user=%s port=%s host=%s connect_timeout=5',
    current_database(), current_user, current_setting('port'),
    coalesce(nullif(btrim(split_part(current_setting('unix_socket_directories'), ',', 1)), ''), '127.0.0.1'));
  app text := left(current_setting('application_name'), 42) || '_byo697_' || pg_backend_pid();
  holder integer;
  contender integer;
  answer jsonb;
  first_answer jsonb;
  deadline timestamptz;
  job uuid;
  queued_job uuid;
  video_job uuid;
  worker_job uuid;
  worker_owner uuid;
  foreign_owner uuid;
  token uuid := gen_random_uuid();
  sent integer;
  request_key constant text := 'request-697';
  refs constant jsonb := '["data:image/png;base64,AAAA"]';
BEGIN
  PERFORM extensions.dblink_connect('byo697_a', dsn || ' application_name=' || app || 'a');
  PERFORM extensions.dblink_connect('byo697_b', dsn || ' application_name=' || app || 'b');
  PERFORM extensions.dblink_exec('byo697_a', 'SET statement_timeout = ''30s''');
  PERFORM extensions.dblink_exec('byo697_b', 'SET statement_timeout = ''30s''');
  PERFORM extensions.dblink_exec('byo697_a', 'SET ROLE service_role');
  PERFORM extensions.dblink_exec('byo697_b', 'SET ROLE service_role');
  SELECT pid INTO STRICT holder FROM extensions.dblink('byo697_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO STRICT contender FROM extensions.dblink('byo697_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  FOR f IN SELECT * FROM byo_697_fixture WHERE quota IN ('hourly', 'concurrent') LOOP
    ASSERT public.reserve_byo_generation_697(f.owner, 'lookup', 'fixture-model', '{}', request_key)
      = '{"outcome":"new"}', 'A fresh lookup must not allocate a row';
    PERFORM extensions.dblink_exec('byo697_a', 'BEGIN ISOLATION LEVEL READ COMMITTED');
    SELECT result INTO STRICT first_answer FROM extensions.dblink('byo697_a', format(
      'SELECT public.reserve_byo_generation_697(%L, ''image_sync'', ''fixture-model'', ''{}'', %L)',
      f.owner, request_key)) AS t(result jsonb);
    ASSERT first_answer->>'outcome' = 'reserved', 'The image must take the last slot';
    job := (first_answer->>'job_id')::uuid;
    sent := extensions.dblink_send_query('byo697_b', format(
      'SELECT public.reserve_byo_generation_697(%L, ''video'', ''fixture-model'', ''{}'')', f.owner));
    ASSERT sent = 1, 'Could not start the video contender';
    deadline := clock_timestamp() + interval '2 seconds';
    WHILE NOT (holder = ANY(pg_blocking_pids(contender))) LOOP
      IF extensions.dblink_is_busy('byo697_b') = 0 OR clock_timestamp() >= deadline THEN
        RAISE EXCEPTION 'The video contender did not wait for the image admission (% limit)', f.quota;
      END IF;
      PERFORM pg_sleep(0.02);
    END LOOP;
    PERFORM extensions.dblink_exec('byo697_a', 'COMMIT');
    SELECT result INTO STRICT answer FROM extensions.dblink_get_result('byo697_b') AS t(result jsonb);
    PERFORM 1 FROM extensions.dblink_get_result('byo697_b') AS t(result jsonb);
    ASSERT answer = jsonb_build_object('outcome', 'limited', 'reason', f.quota), 'The same slot cannot admit a video';
    ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = job) = 'dispatched',
      'A sync image starts dispatched';
    ASSERT (SELECT count(*) FROM public.ai_generation_jobs WHERE user_id = f.owner)
      = CASE WHEN f.quota = 'hourly' THEN 10 ELSE 2 END, 'The refused video must not insert a row';
    ASSERT public.reserve_byo_generation_697(f.owner, 'image_async', 'fixture-model', '{}', request_key)
      = jsonb_build_object('outcome', 'replayed', 'job_id', job), 'Replay must win over the limit, across image kinds';

    IF f.quota = 'hourly' THEN
      foreign_owner := f.owner;
      UPDATE public.ai_generation_jobs SET status = 'failed', params = params || '{"failure_class":"definite"}'
      WHERE id = job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = job) = 'released';
      ASSERT public.reserve_byo_generation_697(f.owner, 'lookup', 'fixture-model', '{}', request_key)
        = jsonb_build_object('outcome', 'replayed', 'job_id', job), 'Definite rejection must not erase the request';
      answer := public.reserve_byo_generation_697(f.owner, 'video', 'fixture-model', '{}');
      ASSERT answer->>'outcome' = 'reserved', 'Definite rejection frees the hourly slot';
      video_job := (answer->>'job_id')::uuid;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = video_job) = 'dispatched';
      UPDATE public.ai_generation_jobs SET provider_job_id = 'accepted-fixture' WHERE id = video_job;
      UPDATE public.ai_generation_jobs SET status = 'failed' WHERE id = video_job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = video_job) = 'spent';
      ASSERT public.reserve_byo_generation_697(f.owner, 'video', 'fixture-model', '{}')
        = '{"outcome":"limited","reason":"hourly"}', 'A known accepted failure spends the hourly slot';
      UPDATE public.ai_generation_jobs SET byo_reserved_at = now() - interval '61 minutes' WHERE id = video_job;
      ASSERT public.reserve_byo_generation_697(f.owner, 'video', 'fixture-model', '{}')->>'outcome' = 'reserved',
        'A completed accepted job no longer limits either budget after an hour';
    ELSE
      UPDATE public.ai_generation_jobs SET status = 'succeeded' WHERE id = job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = job) = 'spent';
      answer := public.reserve_byo_generation_697(f.owner, 'image_async', 'fixture-model', '{}', 'queue-timeout-697', refs);
      ASSERT answer->>'outcome' = 'queued';
      queued_job := (answer->>'job_id')::uuid;
      ASSERT (SELECT status = 'queued' AND byo_state = 'held' AND dispatched_at IS NULL
        FROM public.ai_generation_jobs WHERE id = queued_job);
      UPDATE public.ai_generation_jobs SET status = 'timeout', params = params || '{"error_code":"ai_queue_timeout"}'
      WHERE id = queued_job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = queued_job) = 'released',
        'A queue timeout before dispatch releases the BYO reservation';
      ASSERT public.reserve_byo_generation_697(f.owner, 'lookup', 'fixture-model', '{}', 'queue-timeout-697')
        = jsonb_build_object('outcome', 'replayed', 'job_id', queued_job), 'Queue timeout preserves lookup replay';
      ASSERT public.reserve_byo_generation_697(f.owner, 'image_async', 'fixture-model', '{}', 'queue-timeout-697', refs)
        = jsonb_build_object('outcome', 'replayed', 'job_id', queued_job), 'Queue timeout preserves admission replay';
      ASSERT (SELECT status = 'timeout' AND byo_state = 'released' FROM public.ai_generation_jobs WHERE id = queued_job),
        'Replay must not requeue the timed-out job or reacquire capacity';

      answer := public.reserve_byo_generation_697(f.owner, 'image_async', 'fixture-model', '{}', NULL, refs);
      ASSERT answer->>'outcome' = 'queued', 'Success frees concurrency and a null key is valid';
      queued_job := (answer->>'job_id')::uuid;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = queued_job) = 'held';
      ASSERT (SELECT reference_images FROM public.ai_image_job_payloads WHERE job_id = queued_job) = refs;
      UPDATE public.ai_generation_jobs SET dispatched_at = now(), status = 'running' WHERE id = queued_job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = queued_job) = 'dispatched';
      UPDATE public.ai_generation_jobs SET status = 'timeout' WHERE id = queued_job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = queued_job) = 'dispatched';
      UPDATE public.ai_generation_jobs SET status = 'failed', params = params || '{"error_code":"ai_outcome_unknown"}',
        byo_reserved_at = now() - interval '61 minutes' WHERE id = queued_job;
      ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = queued_job) = 'dispatched',
        'A dispatched BYO attempt with an unknown outcome still holds its slot';
      ASSERT public.reserve_byo_generation_697(f.owner, 'video', 'fixture-model', '{}')
        = '{"outcome":"limited","reason":"concurrent"}', 'Unknown dispatch remains active even after an hour';
    END IF;
  END LOOP;
  PERFORM extensions.dblink_disconnect('byo697_a');
  PERFORM extensions.dblink_disconnect('byo697_b');

  SELECT owner INTO STRICT worker_owner FROM byo_697_fixture WHERE quota = 'worker';
  INSERT INTO public.ai_generation_jobs
    (user_id, provider, model_id, modality, credential_source, status, params, claim_token)
  VALUES (worker_owner, 'postora', 'fixture-model', 'image', 'byo', 'running', '{"worker":true}', token)
  RETURNING id INTO worker_job;
  ASSERT public.reserve_byo_generation_697(worker_owner, 'worker', 'fixture-model', '{}',
    p_job_id => worker_job, p_claim_token => gen_random_uuid()) = '{"outcome":"stale"}', 'Wrong claim is stale';
  ASSERT public.reserve_byo_generation_697(foreign_owner, 'worker', 'fixture-model', '{}',
    p_job_id => worker_job, p_claim_token => token) = '{"outcome":"stale"}', 'Another owner cannot bind the job';
  ASSERT public.reserve_byo_generation_697(worker_owner, 'worker', 'fixture-model', '{}',
    p_job_id => worker_job, p_claim_token => token) = jsonb_build_object('outcome', 'reserved', 'job_id', worker_job),
    'The existing row must not count against its own admission at both limits';
  ASSERT (SELECT count(*) FROM public.ai_generation_jobs WHERE user_id = worker_owner) = 10;
  ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = worker_job) = 'dispatched';
  UPDATE public.ai_generation_jobs SET dispatched_at = now() WHERE id = worker_job;
  UPDATE public.ai_generation_jobs SET status = 'failed', claim_token = NULL,
    params = params || '{"failure_class":"definite"}' WHERE id = worker_job;
  ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = worker_job) = 'released',
    'Definite BYO rejection releases a claimed worker reservation even after dispatch';

  INSERT INTO public.ai_generation_jobs
    (user_id, provider, model_id, modality, credential_source, status, params, claim_token)
  VALUES (worker_owner, 'postora', 'fixture-model', 'image', 'byo', 'running', '{"worker":true}', token)
  RETURNING id INTO worker_job;
  ASSERT public.reserve_byo_generation_697(worker_owner, 'worker', 'fixture-model', '{}',
    p_job_id => worker_job, p_claim_token => token) = jsonb_build_object('outcome', 'reserved', 'job_id', worker_job),
    'Definite BYO rejection frees both limits for another claimed worker';
  UPDATE public.ai_generation_jobs SET dispatched_at = now() WHERE id = worker_job;
  UPDATE public.ai_generation_jobs SET status = 'failed', credential_source = 'platform', claim_token = NULL,
    params = params || '{"error_code":"ai_outcome_unknown"}' WHERE id = worker_job;
  ASSERT (SELECT byo_state FROM public.ai_generation_jobs WHERE id = worker_job) = 'released',
    'An ambiguous platform fallback does not retain the rejected BYO reservation';
  ASSERT (SELECT params->>'error_code' = 'ai_outcome_unknown' AND NOT (params ? 'failure_class')
    FROM public.ai_generation_jobs WHERE id = worker_job),
    'Releasing BYO capacity must not mark the ambiguous platform completion as definite';

  DELETE FROM auth.users WHERE id IN (SELECT owner FROM byo_697_fixture);
END $$;
COMMIT;

\echo '=== byo_generation_admission_697: ALL CHECKS PASSED ==='
