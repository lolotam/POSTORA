-- #245: run as a superuser in the marked disposable harness after migrations.
-- The fixture must commit so the two independent dblink sessions can see it.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;

DO $$
BEGIN
  IF current_database() !~ '^[a-z][a-z0-9_]*_harness$' OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_database d
    WHERE d.datname = current_database()
      AND pg_catalog.shobj_description(d.oid, 'pg_database')
          ~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$
  ) THEN
    RAISE EXCEPTION 'This suite requires a marked disposable harness database';
  END IF;
  ASSERT to_regprocedure('public.tiktok_review_create_draft_once(uuid,uuid,uuid)') IS NOT NULL,
    '#245 keyed create RPC is missing';
END $$;

BEGIN;
CREATE TEMP TABLE draft_request_245_fixture AS
SELECT gen_random_uuid() AS owner_a, gen_random_uuid() AS owner_b,
       gen_random_uuid() AS account_a, gen_random_uuid() AS other_a,
       gen_random_uuid() AS account_b, gen_random_uuid() AS request_id,
       gen_random_uuid() AS fresh_id, gen_random_uuid() AS refused_id;

INSERT INTO auth.users (id, email)
SELECT u, 'tiktok-draft-245-' || u::text || '@example.invalid'
FROM draft_request_245_fixture f CROSS JOIN LATERAL (VALUES (f.owner_a), (f.owner_b)) AS users(u);

INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
SELECT a, u, 'tiktok', a::text, 'draft_request_245', 'fixture-token', true
FROM draft_request_245_fixture f CROSS JOIN LATERAL
  (VALUES (f.account_a, f.owner_a), (f.other_a, f.owner_a), (f.account_b, f.owner_b)) AS accounts(a, u);
COMMIT;

BEGIN ISOLATION LEVEL READ COMMITTED;
DO $$
DECLARE
  f pg_temp.draft_request_245_fixture%ROWTYPE;
  v_dsn text := format('dbname=%s user=%s port=%s host=%s connect_timeout=5',
    current_database(), current_user, current_setting('port'),
    coalesce(nullif(btrim(split_part(current_setting('unix_socket_directories'), ',', 1)), ''), '127.0.0.1'));
  v_app text := CASE WHEN starts_with(current_setting('application_name'), 'dbh_')
    THEN left(current_setting('application_name'), 48) ELSE 'tiktok_draft' END
    || '_245_' || pg_backend_pid();
  v_call text;
  v_holder integer;
  v_contender integer;
  v_sent integer;
  v_deadline timestamptz;
  v_first jsonb;
  v_replay jsonb;
  v_archived public.tiktok_review_drafts;
  v_next public.tiktok_review_drafts;
  v_stored jsonb;
  v_tuple tid;
  v_draft_id uuid;
  v_role text;
  v_case record;
BEGIN
  SELECT * INTO STRICT f FROM pg_temp.draft_request_245_fixture;
  v_call := format('SELECT to_jsonb(d) FROM public.tiktok_review_create_draft_once(%L, %L, %L) AS d',
    f.owner_a, f.account_a, f.request_id);

  PERFORM extensions.dblink_connect('draft245_a', v_dsn || ' application_name=' || v_app || 'a');
  PERFORM extensions.dblink_connect('draft245_b', v_dsn || ' application_name=' || v_app || 'b');
  PERFORM extensions.dblink_exec('draft245_a', 'SET statement_timeout = ''30s''');
  PERFORM extensions.dblink_exec('draft245_b', 'SET statement_timeout = ''30s''');
  PERFORM extensions.dblink_exec('draft245_b', 'SET default_transaction_isolation = ''read committed''');
  PERFORM extensions.dblink_exec('draft245_a', 'SET ROLE service_role');
  PERFORM extensions.dblink_exec('draft245_b', 'SET ROLE service_role');
  SELECT pid INTO STRICT v_holder FROM extensions.dblink('draft245_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO STRICT v_contender FROM extensions.dblink('draft245_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM extensions.dblink_exec('draft245_a', 'BEGIN ISOLATION LEVEL READ COMMITTED');
  SELECT draft INTO STRICT v_first FROM extensions.dblink('draft245_a', v_call) AS t(draft jsonb);
  v_sent := extensions.dblink_send_query('draft245_b', v_call);
  ASSERT v_sent = 1, 'Could not start the concurrent request';
  v_deadline := clock_timestamp() + interval '10 seconds';
  WHILE NOT (v_holder = ANY(pg_blocking_pids(v_contender))) LOOP
    IF extensions.dblink_is_busy('draft245_b') = 0 OR clock_timestamp() >= v_deadline THEN
      RAISE EXCEPTION 'Concurrent same-key request did not wait for the uncommitted acceptance';
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  PERFORM extensions.dblink_exec('draft245_a', 'COMMIT');
  SELECT draft INTO STRICT v_replay FROM extensions.dblink_get_result('draft245_b') AS t(draft jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('draft245_b') AS t(draft jsonb);
  PERFORM extensions.dblink_disconnect('draft245_b');

  v_draft_id := (v_first ->> 'id')::uuid;
  ASSERT v_draft_id IS NOT NULL AND (v_first ->> 'user_id')::uuid = f.owner_a
    AND (v_first ->> 'social_account_id')::uuid = f.account_a
    AND v_first ->> 'state' = 'pending_review' AND (v_first ->> 'revision')::integer = 1,
    'First acceptance must return the new owner-bound draft';
  ASSERT v_replay IS NOT DISTINCT FROM v_first, 'Concurrent replay must return the original draft and timestamps';
  SELECT to_jsonb(d), d.ctid INTO STRICT v_stored, v_tuple
    FROM public.tiktok_review_drafts d WHERE d.user_id = f.owner_a;
  ASSERT v_stored IS NOT DISTINCT FROM v_first, 'Exactly one draft must persist unchanged after the race';
  ASSERT (SELECT count(*) FROM public.tiktok_review_draft_requests WHERE user_id = f.owner_a) = 1
    AND EXISTS (SELECT 1 FROM public.tiktok_review_draft_requests
                WHERE user_id = f.owner_a AND request_id = f.request_id
                  AND social_account_id = f.account_a AND draft_id = v_draft_id),
    'Exactly one receipt must link the accepted request to its draft';

  SELECT draft INTO STRICT v_replay FROM extensions.dblink('draft245_a', v_call) AS t(draft jsonb);
  ASSERT v_replay IS NOT DISTINCT FROM v_first
    AND (SELECT ctid FROM public.tiktok_review_drafts WHERE id = v_draft_id) = v_tuple,
    'Sequential replay after commit must leave the original draft untouched';
  PERFORM extensions.dblink_disconnect('draft245_a');

  SET LOCAL ROLE service_role;
  v_next := public.tiktok_review_create_draft_once(f.owner_a, f.account_a, f.fresh_id);
  ASSERT v_next.id IS NOT NULL AND v_next.id <> v_draft_id AND v_next.user_id = f.owner_a
    AND v_next.social_account_id = f.account_a
    AND (SELECT count(*) FROM public.tiktok_review_drafts WHERE user_id = f.owner_a) = 2,
    'A fresh key on the same account must create a distinct draft';

  v_next := public.tiktok_review_create_draft_once(f.owner_b, f.account_b, f.request_id);
  ASSERT v_next.id IS NOT NULL AND v_next.id <> v_draft_id AND v_next.user_id = f.owner_b
    AND v_next.social_account_id = f.account_b,
    'A different owner must be able to use the same key independently';

  v_archived := public.tiktok_review_transition(f.owner_a, v_draft_id, 1, 'archive', NULL);
  ASSERT v_archived.state = 'archived' AND v_archived.revision = 2, 'The fixture must archive the original draft';
  RESET ROLE;
  UPDATE public.social_accounts SET is_active = false WHERE id = f.account_a;
  SELECT ctid INTO STRICT v_tuple FROM public.tiktok_review_drafts WHERE id = v_draft_id;

  SET LOCAL ROLE service_role;
  v_next := public.tiktok_review_create_draft_once(f.owner_a, f.account_a, f.request_id);
  ASSERT v_next IS NOT DISTINCT FROM v_archived
    AND (SELECT ctid FROM public.tiktok_review_drafts WHERE id = v_draft_id) = v_tuple,
    'Replay after disconnect must return the current archived draft without an update';

  FOR v_case IN SELECT * FROM (VALUES
    (f.other_a, f.request_id, 'TIKTOK_REVIEW_REQUEST_CONFLICT'),
    (f.account_b, f.refused_id, 'TIKTOK_REVIEW_ACCOUNT_NOT_FOUND'),
    (f.account_a, f.refused_id, 'TIKTOK_REVIEW_ACCOUNT_NOT_FOUND')
  ) AS refusals(account_id, request_id, message) LOOP
    BEGIN
      PERFORM public.tiktok_review_create_draft_once(f.owner_a, v_case.account_id, v_case.request_id);
      RAISE EXCEPTION 'Draft request should have failed with %', v_case.message USING ERRCODE = 'assert_failure';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      ASSERT SQLERRM = v_case.message, format('Expected %s, got %s', v_case.message, SQLERRM);
    END;
  END LOOP;
  ASSERT (SELECT count(*) FROM public.tiktok_review_drafts WHERE user_id = f.owner_a) = 2
    AND (SELECT count(*) FROM public.tiktok_review_draft_requests WHERE user_id = f.owner_a) = 2,
    'Replays and refused requests must not add drafts or receipts';
  RESET ROLE;

  ASSERT (SELECT relrowsecurity FROM pg_catalog.pg_class
          WHERE oid = 'public.tiktok_review_draft_requests'::regclass),
    'RLS must be enabled on the receipt table';
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    ASSERT NOT has_function_privilege(v_role, 'public.tiktok_review_create_draft_once(uuid,uuid,uuid)', 'EXECUTE'),
      format('%s must not execute keyed create', v_role);
    ASSERT NOT has_any_column_privilege(v_role, 'public.tiktok_review_draft_requests', 'SELECT,INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(v_role, 'public.tiktok_review_draft_requests', 'DELETE,TRUNCATE,TRIGGER'),
      format('%s must not access the receipt table', v_role);
  END LOOP;
  ASSERT has_table_privilege('service_role', 'public.tiktok_review_draft_requests', 'SELECT')
    AND has_table_privilege('service_role', 'public.tiktok_review_draft_requests', 'INSERT')
    AND NOT has_any_column_privilege('service_role', 'public.tiktok_review_draft_requests', 'UPDATE,REFERENCES')
    AND NOT has_table_privilege('service_role', 'public.tiktok_review_draft_requests', 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'),
    'service_role must have only SELECT and INSERT on the receipt table';

  DELETE FROM public.social_accounts WHERE id = f.account_a;
  ASSERT NOT EXISTS (SELECT 1 FROM public.tiktok_review_drafts WHERE user_id = f.owner_a)
    AND EXISTS (SELECT 1 FROM public.tiktok_review_draft_requests
                WHERE user_id = f.owner_a AND request_id = f.request_id AND draft_id = v_draft_id),
    'Account deletion must remove the draft but keep its acceptance receipt';

  SET LOCAL ROLE service_role;
  BEGIN
    PERFORM public.tiktok_review_create_draft_once(f.owner_a, f.account_a, f.request_id);
    RAISE EXCEPTION 'A deleted accepted draft must not be recreated' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    ASSERT SQLERRM = 'TIKTOK_REVIEW_DRAFT_NOT_FOUND', 'Replay after cascade returned: ' || SQLERRM;
  END;
  RESET ROLE;

  DELETE FROM auth.users WHERE id IN (f.owner_a, f.owner_b);
  ASSERT NOT EXISTS (SELECT 1 FROM public.tiktok_review_draft_requests WHERE user_id IN (f.owner_a, f.owner_b)),
    'Deleting a fixture owner must also remove that owner''s receipts';
END $$;
COMMIT;

\echo '=== tiktok_draft_request_245: ALL CHECKS PASSED ==='
