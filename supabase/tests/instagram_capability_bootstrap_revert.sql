-- supabase/tests/instagram_capability_bootstrap_revert.sql
--
-- The revert rehearsal of plan section 3.5 (the hard gate before the canary).
--
-- It installs an account through the REAL begin_/commit_/complete_ RPCs, runs
-- the operator script with the install's receipt id, and asserts that the
-- account is back to "no binding, no capability row", that the legacy
-- social_accounts row is byte-for-byte unchanged, that the credential tables'
-- provenance and linkage triggers did not block the deletes, and that a second
-- bootstrap succeeds afterwards.
--
-- Negative controls, each asserting that the script REFUSES and changes
-- nothing: an account installed through OAuth, an account whose credential is
-- shared, an account that had a non-authoritative capability row before the
-- install, an account that had a binding before the install, an account whose
-- generation moved through the real reconciliation writer, and a concurrent
-- refresh (a second session holding the lifecycle lock).
--
-- Two more rehearsals: replaying the FIRST receipt id after the second install
-- refuses and changes nothing, and the discarded attempt budget is recorded
-- before the job is deleted.
--
-- A pre-existing fence survives a successful revert. A pre-existing `pending`
-- job is installed to a terminal state, reverted, and the real
-- dispatch_analytics_legacy_bootstrap then returns the account again.
--
-- The operator script is INCLUDED, not copied: the suite must exercise the
-- file the operator runs. The script's implementation is a session-local
-- function, so the suite loads it with `revert_define_only` and calls it.
--
-- Fixtures are committed first (phase 0) because the concurrency control
-- needs a second PostgreSQL session to see the account it locks. Everything
-- the other scenarios write is rolled back (phase 1). The concurrency control
-- installs in its own committed transaction (phase 2) and is cleaned up at
-- the end.
--
-- The token literals below are synthetic. No assertion message prints one.

\set ON_ERROR_STOP on

-- The operator script's implementation, as a session-local function.
\set revert_define_only 1
\ir ../../scripts/ops/revert-instagram-capability-bootstrap.sql

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- Fixtures.
--
--   owner A  ac040000-...-0001
--   page     ac040000-...-0010  the one Facebook Page every account links to
--   A1       ...-0011  the happy path, and the receipt replay
--   A2       ...-0012  a capability row that existed before the install
--   A3       ...-0013  a binding that existed before the install
--   A4       ...-0014  an OAuth install, not a bootstrap install
--   A5       ...-0015  an account whose credential another account shares
--   A5b      ...-0016  the other account on that credential
--   A6       ...-0017  a generation moved by the real reconciliation writer
--   A7       ...-0018  a `pending` job that existed before the install
--   A8       ...-0019  a connection fence that existed before the run
--   A9       ...-0020  the concurrent refresh
--   A10      ...-0021  a job whose attempt budget is about to be discarded
--   A11      ...-0022  a job whose attempts have all aged out
--   A12      ...-0023  a capability row another writer created after the run
-- ---------------------------------------------------------------------------
-- A committed secret must have a binding: the deferred constraint trigger on
-- the credential table fires at commit, so the fixtures commit together.
-- The suite is re-runnable: a previous run that failed half-way leaves its
-- fixtures and its settings behind, and they are restored first.
DROP FUNCTION IF EXISTS public.revert_test_policy(uuid[]), public.revert_test_install(uuid, jsonb, timestamptz),
  public.revert_test_state(uuid), public.revert_test_refuse(uuid, uuid, timestamptz, text, text),
  public.revert_test_hold_guard(uuid), public.revert_test_wait_writer();
DO $precleanup$
BEGIN
  -- The suite's own rows, by construction. Another writer never uses this
  -- prefix, so these are safe to remove whatever else the database holds.
  DELETE FROM public.analytics_legacy_bootstrap_audit WHERE social_account_id::text LIKE 'ac040000-%';
  DELETE FROM public.analytics_legacy_bootstrap_epochs WHERE subject_id::text LIKE 'ac040000-%';
  DELETE FROM auth.users WHERE id = 'ac040000-0000-4000-8000-000000000001';
  -- The settings are restored ONLY when a previous rehearsal of THIS suite
  -- left its own marker AND the current allowlist holds nothing but this
  -- suite's own fixture accounts. A marker that outlived its rehearsal must
  -- not overwrite the state of a run that took over after it.
  IF to_regclass('public.revert_test_saved_settings') IS NOT NULL
     AND NOT EXISTS (SELECT 1
                       FROM jsonb_array_elements_text(
                         (SELECT value -> 'account_ids' FROM public.app_settings
                           WHERE key = 'analytics_legacy_bootstrap_policy')) AS t(id)
                      WHERE t.id NOT LIKE 'ac040000-%') THEN
    UPDATE public.app_settings SET value = 'false'::jsonb
     WHERE key = 'analytics_legacy_bootstrap_enabled';
    UPDATE public.app_settings SET value = jsonb_build_object(
      'version', 1, 'account_ids', jsonb_build_array(), 'max_accounts_per_run', 5,
      'max_attempts_per_account_per_day', 3)
     WHERE key = 'analytics_legacy_bootstrap_policy';
    UPDATE public.analytics_legacy_bootstrap_run
       SET holder = NULL, lease_until = NULL, calls = 0, pause_until = NULL;
  END IF;
END;
$precleanup$;

DROP TABLE IF EXISTS public.revert_test_saved_settings;

-- The baseline the operator starts from: the master switch off and an empty
-- allowlist. The precleanup above restores it, so a re-run starts from the
-- same place as the first one.
DO $baseline$
BEGIN
  ASSERT (SELECT value = 'false'::jsonb FROM public.app_settings WHERE key = 'analytics_legacy_bootstrap_enabled'),
    'the baseline master switch must be false';
  ASSERT (SELECT value -> 'account_ids' = '[]'::jsonb FROM public.app_settings WHERE key = 'analytics_legacy_bootstrap_policy'),
    'the baseline allowlist must be empty';
  -- A worker that holds a lease or a pause is somebody else's state, even
  -- with the switch off and an empty allowlist.
  ASSERT (SELECT lease_until IS NULL OR lease_until < clock_timestamp() FROM public.analytics_legacy_bootstrap_run),
    'the baseline worker must hold no live lease';
  ASSERT (SELECT pause_until IS NULL OR pause_until <= clock_timestamp() FROM public.analytics_legacy_bootstrap_run),
    'the baseline worker must not be paused';
END;
$baseline$;

BEGIN;

INSERT INTO auth.users (id, email)
VALUES ('ac040000-0000-4000-8000-000000000001', 'revert-owner@example.invalid');

INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token,
   token_expires_at, is_active, account_metadata, ig_auth_type)
VALUES
  ('ac040000-0000-4000-8000-000000000010', 'ac040000-0000-4000-8000-000000000001',
   'facebook', '400010', 'revert_page', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, jsonb_build_object('user_token',gen_random_uuid()::text), NULL),
  ('ac040000-0000-4000-8000-000000000011', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400011', 'revert_a1', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000012', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400012', 'revert_a2', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000013', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400013', 'revert_a3', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000014', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400014', 'revert_a4', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000015', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400015', 'revert_a5', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000016', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400016', 'revert_a5b', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000017', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400017', 'revert_a6', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000018', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400018', 'revert_a7', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000019', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400019', 'revert_a8', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000020', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400020', 'revert_a9', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000021', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400021', 'revert_a10', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000022', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400022', 'revert_a11', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000023', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400023', 'revert_a12', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page'),
  ('ac040000-0000-4000-8000-000000000024', 'ac040000-0000-4000-8000-000000000001',
   'instagram', '400024', 'revert_a13', gen_random_uuid()::text, '2099-01-01T00:00:00Z',
   true, '{"facebook_page_id":"400010"}'::jsonb, 'facebook_page');

-- A2: a capability row that existed before the run. It is not authoritative,
-- so the install would update it in place.
INSERT INTO public.instagram_account_capabilities
  (social_account_id, user_id, login_kind, permission_read_state, credential_generation, created_at)
VALUES ('ac040000-0000-4000-8000-000000000012', 'ac040000-0000-4000-8000-000000000001',
  'page_linked', 'unknown', 0, now() - interval '1 hour');

-- A3: a binding that existed before the run, on a grant that is already
-- expired, so the install replaces it in place with a fresh grant.
INSERT INTO public.facebook_user_credentials
  (id, user_id, token, provider_user_id, provenance_source, provenance_captured_at, token_expires_at, created_at)
VALUES ('ac040000-0000-4000-8000-000000000040', 'ac040000-0000-4000-8000-000000000001',
  gen_random_uuid()::text, '300010', 'oauth_exchange', now() - interval '2 hours',
  now() - interval '1 day', now() - interval '1 hour');
INSERT INTO public.facebook_user_credential_bindings
  (social_account_id, user_id, platform, credential_id, evidence_source, connection_version, created_at)
VALUES ('ac040000-0000-4000-8000-000000000013', 'ac040000-0000-4000-8000-000000000001',
  'instagram', 'ac040000-0000-4000-8000-000000000040', 'migrated_instagram_account_credential', 1,
  now() - interval '1 hour');

-- A4: an account installed through OAuth. Its rows carry OAuth evidence, not
-- bootstrap evidence.
INSERT INTO public.facebook_user_credentials
  (id, user_id, token, provider_user_id, provenance_source, provenance_captured_at, token_expires_at)
VALUES ('ac040000-0000-4000-8000-000000000041', 'ac040000-0000-4000-8000-000000000001',
  gen_random_uuid()::text, '300010', 'oauth_exchange', now(), now() + interval '1 hour');
INSERT INTO public.facebook_user_credential_bindings
  (social_account_id, user_id, platform, credential_id, verified_facebook_user_id,
   verified_facebook_page_id, verified_instagram_user_id, evidence_source, connection_version)
VALUES ('ac040000-0000-4000-8000-000000000014', 'ac040000-0000-4000-8000-000000000001',
  'instagram', 'ac040000-0000-4000-8000-000000000041', '300010', '400010', '400014',
  'oauth_exchange', 1);
INSERT INTO public.instagram_account_capabilities
  (social_account_id, user_id, login_kind, permission_read_state, granted_scopes, scopes_read_at, credential_generation)
VALUES ('ac040000-0000-4000-8000-000000000014', 'ac040000-0000-4000-8000-000000000001',
  'page_linked', 'ok', ARRAY['instagram_content_publish','instagram_manage_insights'], now(), 1);

-- A7: a `pending` job that existed before the run.
INSERT INTO public.analytics_legacy_bootstrap_jobs
  (social_account_id, user_id, platform, login_kind, idempotency_key, state)
VALUES ('ac040000-0000-4000-8000-000000000018', 'ac040000-0000-4000-8000-000000000001',
  'instagram', 'page_linked', gen_random_uuid(), 'pending');

-- A8: a connection fence that existed before the run.
INSERT INTO public.facebook_user_credential_connection_fences
  (social_account_id, user_id, platform, connection_version, created_at)
VALUES ('ac040000-0000-4000-8000-000000000019', 'ac040000-0000-4000-8000-000000000001',
  'instagram', 1, now() - interval '1 hour');

CREATE TABLE public.revert_test_saved_settings AS
  SELECT key, value FROM public.app_settings WHERE key LIKE 'analytics_legacy_bootstrap_%';

COMMIT;

-- ---------------------------------------------------------------------------
-- Helpers. They live in public so the second PostgreSQL session can reach
-- them, and they are dropped again at the end of the suite.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.revert_test_policy(ids uuid[]) RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
  UPDATE public.app_settings SET value = 'true' WHERE key = 'analytics_legacy_bootstrap_enabled';
  UPDATE public.app_settings SET value = jsonb_build_object(
    'version', 1, 'account_ids', ids, 'max_accounts_per_run', 5, 'max_attempts_per_account_per_day', 3)
   WHERE key = 'analytics_legacy_bootstrap_policy';
  UPDATE public.analytics_legacy_bootstrap_run SET lease_until = NULL, pause_until = NULL;
END;
$fn$;

CREATE TABLE pg_temp.revert_test_runs (account_id uuid PRIMARY KEY, run_started_at timestamptz NOT NULL);

-- The install, through the real RPCs. The run start is the instant of the
-- transaction that installs, which is what the operator records when
-- committing that run's settings. The receipt id of the install is returned:
-- it is what a revert of that install names. A caller that needs a run start
-- from before the install passes it, which is how a row another writer
-- created after the run started is modelled.
CREATE FUNCTION public.revert_test_install(p_account uuid, p_scopes jsonb, p_run_started_at timestamptz DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE
  v_run_id uuid := gen_random_uuid();
  v_capture jsonb;
  v_installed jsonb;
  v_completed jsonb;
  v_receipt uuid;
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  INSERT INTO pg_temp.revert_test_runs (account_id, run_started_at)
    VALUES (p_account, COALESCE(p_run_started_at, now()))
    ON CONFLICT (account_id) DO UPDATE SET run_started_at = EXCLUDED.run_started_at;
  PERFORM public.revert_test_policy(ARRAY[p_account]);
  PERFORM public.dispatch_analytics_legacy_bootstrap(v_run_id);
  v_capture := public.begin_analytics_legacy_bootstrap(p_account, gen_random_uuid(), v_run_id);
  IF v_capture ->> 'state' IS DISTINCT FROM 'verifying' THEN
    RAISE EXCEPTION 'revert test: % did not enter verification: %', p_account, v_capture ->> 'state';
  END IF;
  PERFORM public.permit_analytics_legacy_bootstrap(v_run_id, (v_capture ->> 'job_id')::uuid,
    (v_capture ->> 'lease_id')::uuid, (v_capture ->> 'revision')::bigint, '200001');
  v_installed := public.commit_analytics_legacy_bootstrap((v_capture ->> 'job_id')::uuid,
    (v_capture ->> 'lease_id')::uuid, (v_capture ->> 'revision')::bigint,
    jsonb_build_object('app_id', '200001', 'provider_user_id', '300010',
      'page_id', v_capture -> 'capture' ->> 'page_id',
      'instagram_user_id', v_capture -> 'capture' ->> 'platform_user_id',
      'token_type', 'USER', 'verified_at', clock_timestamp(), 'expires_at', clock_timestamp() + interval '1 hour'));
  IF v_installed ->> 'state' IS DISTINCT FROM 'permission_pending' THEN
    RAISE EXCEPTION 'revert test: % did not install: %', p_account, v_installed ->> 'state';
  END IF;
  v_completed := public.complete_analytics_legacy_bootstrap((v_capture ->> 'job_id')::uuid,
    (v_capture ->> 'lease_id')::uuid, (v_installed ->> 'revision')::bigint,
    jsonb_build_object('state', 'ok', 'scopes', p_scopes, 'observed_at', clock_timestamp()));
  SELECT id INTO STRICT v_receipt FROM public.analytics_legacy_bootstrap_receipts
   WHERE social_account_id = p_account
   ORDER BY installed_at DESC LIMIT 1;
  RETURN jsonb_build_object('capture', v_capture, 'installed', v_installed,
    'completed', v_completed, 'receipt_id', v_receipt);
END;
$fn$;

-- The state a revert is allowed to change, and nothing else. The credential is
-- counted through the receipt, not through the binding: an unbound credential
-- that survived would otherwise be invisible here.
CREATE FUNCTION public.revert_test_state(p_account uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $fn$
  SELECT jsonb_build_object(
    'binding', (SELECT count(*) FROM public.facebook_user_credential_bindings WHERE social_account_id = p_account),
    'credential', (SELECT count(*) FROM public.facebook_user_credentials c
                     JOIN public.analytics_legacy_bootstrap_receipts r ON r.id = c.bootstrap_receipt_id
                    WHERE r.social_account_id = p_account),
    'capability', (SELECT count(*) FROM public.instagram_account_capabilities WHERE social_account_id = p_account),
    'job', (SELECT count(*) FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = p_account),
    'receipt', (SELECT count(*) FROM public.analytics_legacy_bootstrap_receipts WHERE social_account_id = p_account),
    'fence', (SELECT count(*) FROM public.facebook_user_credential_connection_fences WHERE social_account_id = p_account),
    'account', (SELECT to_jsonb(sa) FROM public.social_accounts sa WHERE sa.id = p_account));
$fn$;

-- A refusal: the script must raise the named reason and change nothing.
CREATE FUNCTION public.revert_test_refuse(p_account uuid, p_receipt uuid, p_run_started_at timestamptz, p_sqlstate text, p_reason text)
RETURNS text LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE v_state jsonb; v_error text; v_sqlstate text;
BEGIN
  v_state := public.revert_test_state(p_account);
  BEGIN
    PERFORM pg_temp.revert_instagram_capability_bootstrap(p_account, p_receipt, p_run_started_at);
    RAISE EXCEPTION 'revert test: the revert was accepted for %', p_account;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_error = MESSAGE_TEXT;
    IF v_sqlstate = 'P0001' AND v_error LIKE 'revert test:%' THEN RAISE; END IF;
  END;
  IF v_error IS NULL THEN
    RAISE EXCEPTION 'revert test: the revert was accepted for %', p_account;
  END IF;
  IF v_sqlstate IS DISTINCT FROM p_sqlstate THEN
    RAISE EXCEPTION 'revert test: expected SQLSTATE % but got % with %', p_sqlstate, v_sqlstate, v_error;
  END IF;
  IF v_error NOT LIKE p_reason || '%' THEN
    RAISE EXCEPTION 'revert test: expected % but got %', p_reason, v_error;
  END IF;
  IF public.revert_test_state(p_account) IS DISTINCT FROM v_state THEN
    RAISE EXCEPTION 'revert test: the refused revert changed the state of %', p_account;
  END IF;
  RETURN v_error;
END;
$fn$;

-- The second session of the concurrency control: it takes the same guard
-- advisory lock the refresh path takes and holds it while the script waits.
CREATE FUNCTION public.revert_test_hold_guard(p_account uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('social_account_guard:' || p_account::text));
  PERFORM pg_sleep(2);
  RETURN true;
END;
$fn$;

CREATE FUNCTION public.revert_test_wait_writer() RETURNS void
LANGUAGE plpgsql SET search_path = public, pg_temp AS $fn$
DECLARE v_attempt integer;
BEGIN
  FOR v_attempt IN 1..100 LOOP
    IF EXISTS (SELECT 1 FROM pg_stat_activity
                WHERE application_name = 'postora_revert_race' AND wait_event = 'PgSleep') THEN RETURN; END IF;
    PERFORM pg_sleep(0.01);
  END LOOP;
  RAISE EXCEPTION 'revert test: the competing session did not reach its locked barrier';
END;
$fn$;

REVOKE ALL ON FUNCTION public.revert_test_policy(uuid[]), public.revert_test_install(uuid, jsonb, timestamptz),
  public.revert_test_state(uuid), public.revert_test_refuse(uuid, uuid, timestamptz, text, text),
  public.revert_test_hold_guard(uuid), public.revert_test_wait_writer()
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Phase 1: the scenarios that need no second session.
-- ---------------------------------------------------------------------------
BEGIN;

DO $revert_controls$
DECLARE
  v_owner uuid := 'ac040000-0000-4000-8000-000000000001';
  v_a1 uuid := 'ac040000-0000-4000-8000-000000000011';
  v_a2 uuid := 'ac040000-0000-4000-8000-000000000012';
  v_a3 uuid := 'ac040000-0000-4000-8000-000000000013';
  v_a4 uuid := 'ac040000-0000-4000-8000-000000000014';
  v_a5 uuid := 'ac040000-0000-4000-8000-000000000015';
  v_a5b uuid := 'ac040000-0000-4000-8000-000000000016';
  v_a6 uuid := 'ac040000-0000-4000-8000-000000000017';
  v_a7 uuid := 'ac040000-0000-4000-8000-000000000018';
  v_a8 uuid := 'ac040000-0000-4000-8000-000000000019';
  v_a10 uuid := 'ac040000-0000-4000-8000-000000000021';
  v_a11 uuid := 'ac040000-0000-4000-8000-000000000022';
  v_a12 uuid := 'ac040000-0000-4000-8000-000000000023';
  v_a13 uuid := 'ac040000-0000-4000-8000-000000000024';
  v_scopes jsonb := '["instagram_content_publish","instagram_manage_insights"]'::jsonb;
  v_run timestamptz;
  v_before jsonb;
  v_after jsonb;
  v_result jsonb;
  v_credential uuid;
  v_generation bigint;
  v_reason text;
  v_fence_version bigint;
  v_fence_created timestamptz;
  v_receipt uuid;
  v_second_receipt uuid;
  v_attempt timestamptz;
  v_latest timestamptz;
  v_ages_out_at timestamptz;
BEGIN
  -- S1. The happy path. Install through the real RPCs, then revert.
  v_result := public.revert_test_install(v_a1, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a1;
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a1),
    'S1 the install bound the account';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S1 the install wrote the capability row';
  ASSERT (SELECT count(*) = 1 FROM public.analytics_legacy_bootstrap_receipts WHERE social_account_id = v_a1),
    'S1 the install kept a receipt';
  ASSERT (SELECT count(*) = 1 FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a1),
    'S1 the install kept a job';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a1),
    'S1 the install created the connection fence';
  v_before := public.revert_test_state(v_a1);

  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a1, v_receipt, v_run);
  ASSERT v_result ->> 'status' = 'reverted', 'S1 the revert reported success';
  ASSERT v_result ->> 'install_receipt_id' = v_receipt::text, 'S1 the revert named the receipt it undid';
  ASSERT (SELECT count(*) = 0 FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a1),
    'S1 the binding is gone';
  ASSERT (SELECT count(*) = 0 FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S1 the capability row is gone';
  ASSERT (SELECT count(*) = 0 FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a1),
    'S1 the job is gone';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a1),
    'S1 the fence survives the revert: its advanced version is the burn';
  ASSERT (SELECT count(*) = 0 FROM public.facebook_user_credentials c
            JOIN public.analytics_legacy_bootstrap_receipts r ON r.id = c.bootstrap_receipt_id
           WHERE r.social_account_id = v_a1),
    'S1 the credential is gone: the provenance and linkage triggers did not block the delete';
  ASSERT (SELECT count(*) = 1 FROM public.analytics_legacy_bootstrap_receipts WHERE social_account_id = v_a1),
    'S1 the receipt is kept as the record of what happened';
  ASSERT (SELECT count(*) >= 1 FROM public.analytics_legacy_bootstrap_audit WHERE social_account_id = v_a1),
    'S1 the audit rows are kept';
  ASSERT public.read_instagram_account_capability(v_a1, v_owner) ->> 'capability_present' = 'false',
    'S1 the account reads as having no capability';
  -- The fence is kept: the unbind advanced it, and that advance is the burn
  -- that stops a later bind from recycling a captured connection version.
  SELECT connection_version INTO v_fence_version
    FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a1;
  ASSERT v_fence_version > 1, 'S1 the unbind advanced the fence instead of leaving it at one';
  ASSERT (v_result -> 'removed' ->> 'fence')::bigint = 0,
    'S1 removed.fence must be 0 because the fence is kept';
  ASSERT (v_result ->> 'retained_fence_version')::bigint = v_fence_version,
    'S1 retained_fence_version must report the surviving connection fence version';
  ASSERT (v_result -> 'kept') @> '"connection fence"'::jsonb,
    'S1 kept array must record the retained connection fence';
  v_after := public.revert_test_state(v_a1);
  ASSERT v_after -> 'account' IS NOT DISTINCT FROM v_before -> 'account',
    'S1 the legacy social_accounts row is byte-for-byte unchanged';

  -- S2. The account can be bootstrapped again, and the second install gets a
  --     higher connection version than the first, because the fence survived.
  v_result := public.revert_test_install(v_a1, v_scopes);
  v_second_receipt := (v_result ->> 'receipt_id')::uuid;
  ASSERT v_second_receipt <> v_receipt, 'S2 the second install wrote its own receipt';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S2 a second bootstrap succeeds after the revert';
  ASSERT (SELECT permission_read_state = 'ok' AND granted_scopes @> ARRAY['instagram_content_publish']
           FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S2 the second install is authoritative';
  ASSERT (SELECT credential_generation = 1
           FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S2 the second install has the same generation as the first one';
  ASSERT (SELECT b.connection_version > v_fence_version
           FROM public.facebook_user_credential_bindings AS b
           WHERE b.social_account_id = v_a1),
    'S2 the second install gets a higher connection version, so a stale capture cannot match';
  -- The FIRST receipt no longer names the install that is in place. A second
  -- install of the same account produces the same timestamps and the same
  -- capability generation, so only the receipt id tells the two apart.
  v_reason := (SELECT public.revert_test_refuse(v_a1, v_receipt, v_run, '22023', 'REVERT_RECEIPT_MISMATCH'));
  ASSERT v_reason LIKE 'REVERT_RECEIPT_MISMATCH%', 'S2 replaying the first receipt id refuses';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S2 the refused replay kept the second install';
  v_reason := (SELECT public.revert_test_refuse(v_a1, v_receipt, v_run, '22023', 'REVERT_RECEIPT_MISMATCH'));
  ASSERT v_reason LIKE 'REVERT_RECEIPT_MISMATCH%', 'S2 replaying the first receipt id refuses';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a1),
    'S2 the refused replay kept the second install';
  -- The unbind purge takes the credential with the binding.
  DELETE FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a1;
  DELETE FROM public.instagram_account_capabilities WHERE social_account_id = v_a1;

  -- S3. A pre-existing capability row: the install updates it in place, so
  --     the revert refuses instead of deleting content it cannot restore.
  v_result := public.revert_test_install(v_a2, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a2;
  ASSERT (SELECT created_at < now() - interval '59 minutes'
           FROM public.instagram_account_capabilities WHERE social_account_id = v_a2),
    'S3 the install updated the pre-existing capability row in place';
  v_reason := (SELECT public.revert_test_refuse(v_a2, v_receipt, v_run, '22023', 'REVERT_PREDATES_RUN'));
  ASSERT v_reason LIKE 'REVERT_PREDATES_RUN%', 'S3 the pre-existing capability row refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a2),
    'S3 the refused revert kept the capability row';

  -- S4. A pre-existing binding: the install replaces it in place.
  v_result := public.revert_test_install(v_a3, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a3;
  ASSERT (SELECT created_at < now() - interval '59 minutes'
           FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a3),
    'S4 the install updated the pre-existing binding in place';
  ASSERT (SELECT evidence_source = 'verified_legacy_bootstrap'
           FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a3),
    'S4 the replaced binding carries the bootstrap evidence';
  v_reason := (SELECT public.revert_test_refuse(v_a3, v_receipt, v_run, '22023', 'REVERT_PREDATES_RUN'));
  ASSERT v_reason LIKE 'REVERT_PREDATES_RUN%', 'S4 the pre-existing binding refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a3),
    'S4 the refused revert kept the binding';

  -- S5. An account installed through OAuth.
  v_reason := (SELECT public.revert_test_refuse(v_a4, gen_random_uuid(), now() - interval '1 hour', '22023', 'REVERT_RECEIPT_MISMATCH'));
  ASSERT v_reason LIKE 'REVERT_RECEIPT_MISMATCH%', 'S5 an OAuth install refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a4),
    'S5 the refused revert kept the OAuth binding';

  -- S6. A credential that another account also uses.
  v_result := public.revert_test_install(v_a5, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a5;
  SELECT credential_id INTO STRICT v_credential FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a5;
  INSERT INTO public.facebook_user_credential_bindings
    (social_account_id, user_id, platform, credential_id, verified_facebook_user_id,
     verified_facebook_page_id, verified_instagram_user_id, evidence_source, connection_version)
  VALUES (v_a5b, v_owner, 'instagram', v_credential, '300010', '400010', '400016',
    'oauth_exchange', public.facebook_user_credential_allocate_connection_version(v_a5b, v_owner, 'instagram'));
  v_reason := (SELECT public.revert_test_refuse(v_a5, v_receipt, v_run, '22023', 'REVERT_SHARED_CREDENTIAL'));
  ASSERT v_reason LIKE 'REVERT_SHARED_CREDENTIAL%', 'S6 a shared credential refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_bindings WHERE social_account_id = v_a5),
    'S6 the refused revert kept the binding';
  DELETE FROM public.facebook_user_credential_bindings WHERE social_account_id IN (v_a5, v_a5b);
  DELETE FROM public.instagram_account_capabilities WHERE social_account_id IN (v_a5, v_a5b);
  DELETE FROM public.facebook_user_credentials WHERE id = v_credential;

  -- S7. A generation that moved through the real reconciliation writer.
  v_result := public.revert_test_install(v_a6, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a6;
  SELECT credential_generation INTO v_generation FROM public.instagram_account_capabilities WHERE social_account_id = v_a6;
  v_result := public.begin_meta_account_refresh(v_owner, jsonb_build_object(
    'accounts', jsonb_build_array(jsonb_build_object(
      'social_account_id', v_a6, 'operation', 'facebook_user_token'))));
  v_result := public.write_meta_page_reconciliation_success(v_owner, jsonb_build_object(
    'capture_id', (v_result ->> 'capture_id')::uuid, 'operation', 'page_reconciliation',
    'fields', jsonb_build_object('access_token', gen_random_uuid()::text,
      'facebook_page_id', '400010', 'instagram_user_id', '400017', 'token_expires_at', NULL)));
  ASSERT (SELECT credential_generation = v_generation + 1
           FROM public.instagram_account_capabilities WHERE social_account_id = v_a6),
    'S7 the real reconciliation writer advanced the generation';
  ASSERT (SELECT generation_reason = 'credential_refreshed'
           FROM public.instagram_account_capabilities WHERE social_account_id = v_a6),
    'S7 the real reconciliation writer replaced the generation reason';
  v_reason := (SELECT public.revert_test_refuse(v_a6, v_receipt, v_run, '22023', 'REVERT_GENERATION_MOVED'));
  ASSERT v_reason LIKE 'REVERT_GENERATION_MOVED%', 'S7 a moved generation refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a6),
    'S7 the refused revert kept the capability row';

  -- S8. A pre-existing `pending` job: it is installed to a terminal state,
  --     the revert deletes it, and the real dispatcher picks the account up
  --     again.
  ASSERT (SELECT state = 'pending' FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a7),
    'S8 the pre-existing job starts pending';
  v_result := public.revert_test_install(v_a7, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a7;
  ASSERT (SELECT state = 'ready' AND installed
           FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a7),
    'S8 the install took the pre-existing job to a terminal state';
  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a7, v_receipt, v_run);
  ASSERT (SELECT count(*) = 0 FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a7),
    'S8 the job is deleted whether or not it existed before the run';
  PERFORM public.revert_test_policy(ARRAY[v_a7]);
  v_result := public.dispatch_analytics_legacy_bootstrap(gen_random_uuid());
  ASSERT v_result ->> 'status' = 'dispatched', 'S8 the real dispatcher ran';
  ASSERT v_result -> 'account_ids' = jsonb_build_array(v_a7),
    'S8 the real dispatcher returns the reverted account again';

  -- S9. A fence that existed before the run survives the revert.
  v_result := public.revert_test_install(v_a8, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a8;
  SELECT connection_version, created_at INTO v_fence_version, v_fence_created
    FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a8;
  ASSERT v_fence_version > 1, 'S9 the install advanced the pre-existing fence';
  ASSERT v_fence_created < now() - interval '59 minutes', 'S9 the pre-existing fence kept its created_at';
  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a8, v_receipt, v_run);
  ASSERT (v_result -> 'removed' ->> 'fence')::bigint = 0,
    'S9 removed.fence must be 0 for a surviving pre-existing fence';
  ASSERT (v_result ->> 'retained_fence_version')::bigint >= v_fence_version,
    'S9 retained_fence_version must report the surviving fence version';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a8),
    'S9 a fence that existed before the run survives the revert';
  ASSERT (SELECT connection_version >= v_fence_version
           FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a8),
    'S9 the surviving fence never moves backwards';

  -- S10. The discarded attempt budget. The job carries an attempt inside the
  --      24-hour window, and the revert records the moment that attempt ages
  --      out before it deletes the job that held it.
  v_result := public.revert_test_install(v_a10, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a10;
  v_attempt := clock_timestamp() - interval '3 hours';
  UPDATE public.analytics_legacy_bootstrap_jobs
     SET attempt_times = ARRAY[v_attempt] || attempt_times
   WHERE social_account_id = v_a10;
  -- The script ages out the LATEST attempt inside the window, which is the
  -- install's own attempt, not the one this scenario added.
  SELECT max(t) INTO v_latest FROM unnest(
    (SELECT attempt_times FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id = v_a10)) AS t
   WHERE t > clock_timestamp() - interval '24 hours';
  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a10, v_receipt, v_run);
  v_ages_out_at := (v_result -> 'attempt_budget' ->> 'ages_out_at')::timestamptz;
  ASSERT (v_result -> 'attempt_budget' ->> 'attempts_in_24h')::bigint >= 1,
    'S10 the revert counted the attempt inside the window';
  ASSERT v_ages_out_at = v_latest + interval '24 hours',
    'S10 the run notes carry the moment the last attempt ages out';
  ASSERT v_ages_out_at > clock_timestamp(), 'S10 that moment is in the future, so the exclusion is active';
  ASSERT EXISTS (SELECT 1 FROM public.analytics_legacy_bootstrap_audit
                  WHERE social_account_id = v_a10 AND event = 'revert'
                    AND reason_code = 'attempt_budget_ages_out_at=' ||
                        to_char(v_ages_out_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
    'S10 the audit row carries the ageing-out moment';
  -- The budget is not enforced by the database: the job is gone, so the
  -- dispatcher would take the account again. The recorded moment is what
  -- keeps it off the allowlist until then.
  PERFORM public.revert_test_policy(ARRAY[v_a10]);
  v_result := public.dispatch_analytics_legacy_bootstrap(gen_random_uuid());
  ASSERT v_result -> 'account_ids' = jsonb_build_array(v_a10),
    'S10 the database alone does not enforce the discarded budget';

  -- S11. A revert with no attempt left to age out still has to leave a
  --      record that the destructive operation happened.
  v_result := public.revert_test_install(v_a11, v_scopes);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a11;
  UPDATE public.analytics_legacy_bootstrap_jobs
     SET attempt_times = ARRAY[clock_timestamp() - interval '30 hours']
   WHERE social_account_id = v_a11;
  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a11, v_receipt, v_run);
  ASSERT (v_result -> 'attempt_budget' ->> 'attempts_in_24h')::bigint = 0,
    'S11 the revert counted no attempt inside the window';
  ASSERT (v_result -> 'attempt_budget' ->> 'ages_out_at') IS NULL,
    'S11 there is no moment to age out';
  ASSERT EXISTS (SELECT 1 FROM public.analytics_legacy_bootstrap_audit
                  WHERE social_account_id = v_a11 AND event = 'revert'
                    AND reason_code = 'attempt_budget_ages_out_at=none'),
    'S11 the revert is audited even when no attempt has to age out';

  -- S12. A capability row another writer created AFTER the run started. The
  --      install updates it in place, so its created_at is not the install's
  --      and the revert refuses instead of deleting a row this install did
  --      not create.
  --      The anchors are transaction-relative on purpose: the install stamps
  --      its rows with the transaction start, so a wall-clock anchor would
  --      make the install's own rows pre-date the run on a slow runner.
  v_run := transaction_timestamp() - interval '1 second';
  INSERT INTO public.instagram_account_capabilities
    (social_account_id, user_id, login_kind, permission_read_state, credential_generation, created_at)
    VALUES (v_a12, v_owner, 'page_linked', 'unknown', 0, transaction_timestamp() + interval '1 second');
  v_result := public.revert_test_install(v_a12, v_scopes, v_run);
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a12;
  ASSERT (SELECT created_at > v_run FROM public.instagram_account_capabilities WHERE social_account_id = v_a12),
    'S12 the other writer''s row did not pre-date the run';
  v_reason := (SELECT public.revert_test_refuse(v_a12, v_receipt, v_run, '22023', 'REVERT_NOT_BOOTSTRAP_ROWS'));
  ASSERT v_reason LIKE 'REVERT_NOT_BOOTSTRAP_ROWS%', 'S12 a row this install did not create refuses the revert';
  ASSERT (SELECT count(*) = 1 FROM public.instagram_account_capabilities WHERE social_account_id = v_a12),
    'S12 the refused revert kept the other writer''s row';

  -- S13. A connection fence another writer created after the run started.
  --      The install bumps it instead of creating it, so the revert keeps it:
  --      the high-water mark is not this install's to delete.
  INSERT INTO public.facebook_user_credential_connection_fences
    (social_account_id, user_id, platform, connection_version, created_at)
    VALUES (v_a13, v_owner, 'instagram', 1, transaction_timestamp() + interval '1 second');
  v_result := public.revert_test_install(v_a13, v_scopes, transaction_timestamp() - interval '1 second');
  v_receipt := (v_result ->> 'receipt_id')::uuid;
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a13;
  ASSERT (SELECT created_at > v_run FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a13),
    'S13 the other writer''s fence did not pre-date the run';
  v_result := pg_temp.revert_instagram_capability_bootstrap(v_a13, v_receipt, v_run);
  ASSERT v_result ->> 'status' = 'reverted', 'S13 the revert went ahead';
  ASSERT (v_result -> 'removed' ->> 'fence')::bigint = 0,
    'S13 removed.fence must be 0 when keeping another writer''s fence';
  ASSERT (v_result ->> 'retained_fence_version')::bigint = (
    SELECT connection_version FROM public.facebook_user_credential_connection_fences
     WHERE social_account_id = v_a13),
    'S13 retained_fence_version must report the surviving fence version';
  ASSERT (SELECT count(*) = 1 FROM public.facebook_user_credential_connection_fences WHERE social_account_id = v_a13),
    'S13 a fence this install did not create survives the revert';
END;
$revert_controls$;

ROLLBACK;

-- ---------------------------------------------------------------------------
-- Phase 2: the concurrent refresh. A second PostgreSQL session holds the
-- lifecycle guard lock while the script runs, so the script refuses instead
-- of deleting a refreshed account.
-- ---------------------------------------------------------------------------
BEGIN;
SELECT public.revert_test_install('ac040000-0000-4000-8000-000000000020',
  '["instagram_content_publish","instagram_manage_insights"]'::jsonb);
-- The second session needs the installed account and its lifecycle lock, not
-- a live worker. The settings go back to the baseline before this
-- transaction commits, so a failed race never leaves the worker enabled with
-- a temporary allowlist.
UPDATE public.app_settings SET value = 'false'::jsonb
 WHERE key = 'analytics_legacy_bootstrap_enabled';
UPDATE public.app_settings SET value = jsonb_build_object(
  'version', 1, 'account_ids', jsonb_build_array(), 'max_accounts_per_run', 5,
  'max_attempts_per_account_per_day', 3)
 WHERE key = 'analytics_legacy_bootstrap_policy';
COMMIT;

SELECT extensions.dblink_connect('revert_writer',
  'dbname=' || current_database() || ' user=' || current_user || ' application_name=postora_revert_race');
SELECT extensions.dblink_send_query('revert_writer',
  $q$SELECT public.revert_test_hold_guard('ac040000-0000-4000-8000-000000000020')$q$);
SELECT public.revert_test_wait_writer();

DO $concurrent_refresh$
DECLARE
  v_a9 uuid := 'ac040000-0000-4000-8000-000000000020';
  v_run timestamptz;
  v_receipt uuid;
  v_before jsonb;
  v_error text;
BEGIN
  SELECT run_started_at INTO v_run FROM pg_temp.revert_test_runs WHERE account_id = v_a9;
  SELECT id INTO STRICT v_receipt FROM public.analytics_legacy_bootstrap_receipts
   WHERE social_account_id = v_a9 ORDER BY installed_at DESC LIMIT 1;
  v_before := public.revert_test_state(v_a9);
  BEGIN
    PERFORM pg_temp.revert_instagram_capability_bootstrap(v_a9, v_receipt, v_run);
    RAISE EXCEPTION 'the revert was accepted while the lifecycle lock was busy';
  EXCEPTION WHEN SQLSTATE 'MAR05' THEN v_error := SQLERRM; END;
  ASSERT v_error IS NOT NULL, 'a concurrent refresh refuses the revert';
  ASSERT public.revert_test_state(v_a9) IS NOT DISTINCT FROM v_before,
    'the refused revert changed nothing';
END;
$concurrent_refresh$;

SELECT * FROM extensions.dblink_get_result('revert_writer') AS writer_done(done boolean);
SELECT * FROM extensions.dblink_get_result('revert_writer') AS writer_drained(done boolean);
SELECT extensions.dblink_disconnect('revert_writer');

-- ---------------------------------------------------------------------------
-- Cleanup. The committed fixtures and the committed install of the
-- concurrency control leave the harness database.
-- ---------------------------------------------------------------------------
BEGIN;
DELETE FROM public.analytics_legacy_bootstrap_audit WHERE social_account_id::text LIKE 'ac040000-%';
DELETE FROM public.analytics_legacy_bootstrap_epochs WHERE subject_id::text LIKE 'ac040000-%';
DELETE FROM public.facebook_user_credential_bindings WHERE social_account_id::text LIKE 'ac040000-%';
DELETE FROM public.facebook_user_credentials WHERE user_id = 'ac040000-0000-4000-8000-000000000001';
DELETE FROM public.instagram_account_capabilities WHERE social_account_id::text LIKE 'ac040000-%';
DELETE FROM public.facebook_user_credential_connection_fences WHERE social_account_id::text LIKE 'ac040000-%';
DELETE FROM public.analytics_legacy_bootstrap_receipts WHERE social_account_id::text LIKE 'ac040000-%';
DELETE FROM public.analytics_legacy_bootstrap_jobs WHERE social_account_id::text LIKE 'ac040000-%';
UPDATE public.app_settings a SET value = s.value FROM public.revert_test_saved_settings s WHERE a.key = s.key;
UPDATE public.analytics_legacy_bootstrap_run SET holder = NULL, lease_until = NULL, calls = 0, pause_until = NULL;
DELETE FROM auth.users WHERE id = 'ac040000-0000-4000-8000-000000000001';
DROP TABLE public.revert_test_saved_settings;
DROP FUNCTION public.revert_test_policy(uuid[]), public.revert_test_install(uuid, jsonb, timestamptz),
  public.revert_test_state(uuid), public.revert_test_refuse(uuid, uuid, timestamptz, text, text),
  public.revert_test_hold_guard(uuid), public.revert_test_wait_writer();
COMMIT;

\echo === instagram_capability_bootstrap_revert: ALL CHECKS PASSED ===
