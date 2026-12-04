-- supabase/tests/meta_protected_refresh_cadence.sql
-- Protected Page reconciliation cadence (migration 20261201120000, issue #547).
--
-- One transaction, synthetic fixtures, ROLLBACK. No provider calls and no
-- real tokens. Proves the bookkeeping table is service-only, that the one
-- writer refuses every caller that is not the service role, that it refuses a
-- foreign owner, a non-Meta account, an unknown outcome and a malformed
-- reason, that only a successful reconciliation moves the clock, and that the
-- row disappears with its account.

BEGIN;
SET LOCAL request.jwt.claim.role='service_role';
SELECT set_config('request.jwt.claims','{"role":"service_role"}',true);

-- ---------------------------------------------------------------------------
-- S1. The grant surface. RLS on, no browser policy, no browser privilege,
-- and the writer is the ONLY way to change the table.
-- ---------------------------------------------------------------------------
DO $grants$
DECLARE f regprocedure;
BEGIN
  ASSERT (SELECT relrowsecurity FROM pg_class
           WHERE oid = 'public.meta_protected_refresh_cadence'::regclass),
    'S1 RLS is enabled on meta_protected_refresh_cadence';
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'meta_protected_refresh_cadence'
  ), 'S1 no policy exists on the cadence table';
  ASSERT NOT has_table_privilege('anon', 'public.meta_protected_refresh_cadence', 'SELECT'),
    'S1 anon cannot read the cadence table';
  ASSERT NOT has_table_privilege('authenticated', 'public.meta_protected_refresh_cadence', 'SELECT'),
    'S1 authenticated cannot read the cadence table';
  ASSERT NOT has_table_privilege('anon', 'public.meta_protected_refresh_cadence', 'INSERT,UPDATE,DELETE'),
    'S1 anon cannot write the cadence table';
  ASSERT NOT has_table_privilege('authenticated', 'public.meta_protected_refresh_cadence', 'INSERT,UPDATE,DELETE'),
    'S1 authenticated cannot write the cadence table';
  ASSERT NOT has_table_privilege('service_role', 'public.meta_protected_refresh_cadence', 'INSERT,UPDATE,DELETE'),
    'S1 service_role cannot write the cadence table directly';
  ASSERT has_table_privilege('service_role', 'public.meta_protected_refresh_cadence', 'SELECT'),
    'S1 service_role can read the cadence table';

  f := 'public.record_meta_protected_refresh_outcome(uuid,uuid,text,text,boolean)'::regprocedure;
  ASSERT NOT has_function_privilege('anon', f, 'EXECUTE'),
    'S1 anon cannot execute the cadence writer';
  ASSERT NOT has_function_privilege('authenticated', f, 'EXECUTE'),
    'S1 authenticated cannot execute the cadence writer';
  ASSERT has_function_privilege('service_role', f, 'EXECUTE'),
    'S1 service_role can execute the cadence writer';

  ASSERT (SELECT value->>'mode' FROM public.app_settings
           WHERE key = 'protected_page_refresh_cadence') = 'off',
    'S1 the rollout setting ships off';
  ASSERT (SELECT value->>'interval_days' FROM public.app_settings
           WHERE key = 'protected_page_refresh_cadence') = '7',
    'S1 the rollout setting ships with the seven day interval';
  ASSERT NOT EXISTS (SELECT 1 FROM public.app_settings
                       WHERE key = 'protected_page_refresh_cadence'
                         AND value ? 'latch_expired_grant'),
    'S1 the rollout setting carries no latch flag';
END;
$grants$;

-- ---------------------------------------------------------------------------
-- S2. The fixtures. Two owners, one Facebook account each, and one
-- non-Meta account.
-- ---------------------------------------------------------------------------
DO $fixtures$
DECLARE
  u_a uuid := 'c0de0001-0000-4000-8000-000000000001';
  u_b uuid := 'c0de0002-0000-4000-8000-000000000002';
BEGIN
  INSERT INTO auth.users (id, email)
  VALUES
    (u_a, 'cadence-a-' || u_a::text || '@example.invalid'),
    (u_b, 'cadence-b-' || u_b::text || '@example.invalid');

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, platform_username, access_token, account_metadata)
  VALUES
    ('c0de0011-0000-4000-8000-000000000011', u_a, 'facebook', 'page-cadence-a', 'page_cadence_a', 'page-token-a', '{}'::jsonb),
    ('c0de0012-0000-4000-8000-000000000012', u_a, 'tiktok', 'tt-cadence-a', 'tt_cadence_a', 'tt-token-a', '{}'::jsonb),
    ('c0de0013-0000-4000-8000-000000000013', u_b, 'facebook', 'page-cadence-b', 'page_cadence_b', 'page-token-b', '{}'::jsonb);
END;
$fixtures$;

-- ---------------------------------------------------------------------------
-- S3. A browser session cannot reach the writer. It holds no privilege on
-- the function at all, so the refusal happens before the body runs.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;

DO $browser$
BEGIN
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(
      'c0de0001-0000-4000-8000-000000000001',
      'c0de0011-0000-4000-8000-000000000011',
      'refreshed', NULL);
    RAISE EXCEPTION 'S3 failed: a browser session reached the cadence writer'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END;
$browser$;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- S4. Service claims under another role are refused too. JWT claims alone
-- are not enough to impersonate the service role, which is why the writer
-- also reads the PostgreSQL role. The extra EXECUTE grant exists only for
-- this section and is undone by the ROLLBACK at the end of the file.
-- ---------------------------------------------------------------------------
GRANT EXECUTE ON FUNCTION public.record_meta_protected_refresh_outcome(uuid, uuid, text, text, boolean)
  TO authenticated;
SET LOCAL ROLE authenticated;

DO $impersonation$
DECLARE v_err text;
BEGIN
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(
      'c0de0001-0000-4000-8000-000000000001',
      'c0de0011-0000-4000-8000-000000000011',
      'refreshed', NULL);
    RAISE EXCEPTION 'S4 failed: an impersonating caller reached the cadence writer'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
  END;
  ASSERT v_err = 'PROTECTED_CADENCE_SERVICE_REQUIRED',
    'S4 the impersonation refusal names the service requirement';
END;
$impersonation$;

RESET ROLE;

DO $no_write$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.meta_protected_refresh_cadence),
    'S4 every refused caller wrote nothing';
END;
$no_write$;

-- ---------------------------------------------------------------------------
-- S5. The writer validates its arguments. A foreign owner, a non-Meta
-- account, an unknown outcome and a malformed reason are all refused, and a
-- refused call writes nothing.
-- ---------------------------------------------------------------------------
DO $arguments$
DECLARE
  u_a uuid := 'c0de0001-0000-4000-8000-000000000001';
  fb uuid := 'c0de0011-0000-4000-8000-000000000011';
  tt uuid := 'c0de0012-0000-4000-8000-000000000012';
  fb_b uuid := 'c0de0013-0000-4000-8000-000000000013';
  v_err text;
BEGIN
  -- A foreign owner: the account exists, but not under this owner.
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(u_a, fb_b, 'refreshed', NULL);
    RAISE EXCEPTION 'S5 failed: a foreign owner was accepted'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
  END;
  ASSERT v_err = 'PROTECTED_CADENCE_ACCOUNT_NOT_FOUND',
    'S5 the foreign owner is refused';

  -- A non-Meta account.
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(u_a, tt, 'refreshed', NULL);
    RAISE EXCEPTION 'S5 failed: a non-Meta account was accepted'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
  END;
  ASSERT v_err = 'PROTECTED_CADENCE_ACCOUNT_NOT_FOUND',
    'S5 the non-Meta account is refused';

  -- An unknown outcome.
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'latched', NULL);
    RAISE EXCEPTION 'S5 failed: an unknown outcome was accepted'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
  END;
  ASSERT v_err = 'PROTECTED_CADENCE_INVALID',
    'S5 the unknown outcome is refused';

  -- A malformed reason.
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'deferred', 'Page User Grant Expired');
    RAISE EXCEPTION 'S5 failed: a malformed reason was accepted'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN invalid_parameter_value THEN
    GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
  END;
  ASSERT v_err = 'PROTECTED_CADENCE_INVALID',
    'S5 the malformed reason is refused';

  -- A null outcome.
  BEGIN
    PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, NULL, NULL);
    RAISE EXCEPTION 'S5 failed: a null outcome was accepted'
      USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  ASSERT NOT EXISTS (SELECT 1 FROM public.meta_protected_refresh_cadence),
    'S5 every refused call wrote nothing';
END;
$arguments$;

-- ---------------------------------------------------------------------------
-- S6. Only a successful reconciliation moves the clock. Every other outcome
-- records the outcome and keeps the previous success.
-- ---------------------------------------------------------------------------
DO $clock$
DECLARE
  u_a uuid := 'c0de0001-0000-4000-8000-000000000001';
  fb uuid := 'c0de0011-0000-4000-8000-000000000011';
  v_success timestamptz;
BEGIN
  PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'refreshed', NULL);
  SELECT last_success_at INTO v_success FROM public.meta_protected_refresh_cadence
   WHERE social_account_id = fb;
  ASSERT v_success IS NOT NULL,
    'S6 a successful reconciliation records the clock';
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'refreshed',
    'S6 the outcome is recorded';
  ASSERT (SELECT user_id FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = u_a,
    'S6 the row carries the owner';
  ASSERT (SELECT platform FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'facebook',
    'S6 the row carries the platform of the account';

  PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'deferred', 'page_user_grant_expired');
  ASSERT (SELECT last_success_at FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = v_success,
    'S6 a deferral keeps the last successful reconciliation';
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'deferred',
    'S6 the deferral is recorded';
  ASSERT (SELECT last_reason FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'page_user_grant_expired',
    'S6 the deferral reason is recorded';

  PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'committed_failure', 'provider_invalid_grant');
  ASSERT (SELECT last_success_at FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = v_success,
    'S6 a committed failure keeps the last successful reconciliation';
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'committed_failure',
    'S6 the committed failure is recorded';
  ASSERT (SELECT last_reason FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'provider_invalid_grant',
    'S6 the committed failure category is recorded';

  PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'refreshed', NULL);
  ASSERT (SELECT last_success_at FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) > v_success,
    'S6 a later success moves the clock forward';

  ASSERT (SELECT count(*) FROM public.meta_protected_refresh_cadence) = 1,
    'S6 one account owns one row';
END;
$clock$;

-- ---------------------------------------------------------------------------
-- S6b. A guard deferral rotates the queue and never erases attempt evidence.
--
-- A failed reconciliation followed by a Story skip must still read as a
-- failed attempt: the health classifier trusts last_outcome/last_reason as
-- attempt evidence, so the guard path must not overwrite them.
-- ---------------------------------------------------------------------------
DO $guard$
DECLARE
  u_a uuid := 'c0de0001-0000-4000-8000-000000000001';
  fb uuid := 'c0de0011-0000-4000-8000-000000000011';
BEGIN
  DELETE FROM public.meta_protected_refresh_cadence WHERE social_account_id = fb;

  PERFORM public.record_meta_protected_refresh_outcome(u_a, fb, 'committed_failure', 'provider_invalid_grant');
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'committed_failure',
    'S6b the failed attempt is recorded';

  PERFORM public.record_meta_protected_refresh_outcome(
    u_a, fb, 'deferred', 'story_job_in_flight', p_is_guard_deferral => true);
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'committed_failure',
    'S6b a guard deferral keeps the attempt evidence';
  ASSERT (SELECT last_reason FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'provider_invalid_grant',
    'S6b a guard deferral keeps the attempt reason';
  ASSERT (SELECT last_success_at FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) IS NULL,
    'S6b a guard deferral creates no success';

  -- A fresh row created by a guard deferral alone carries the truthful
  -- deferred outcome: no attempt ever happened. Keep this row for S7.
  DELETE FROM public.meta_protected_refresh_cadence WHERE social_account_id = fb;
  PERFORM public.record_meta_protected_refresh_outcome(
    u_a, fb, 'deferred', 'story_job_in_flight', p_is_guard_deferral => true);
  ASSERT (SELECT last_outcome FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'deferred',
    'S6b a first guard deferral records a deferred outcome';
  ASSERT (SELECT last_reason FROM public.meta_protected_refresh_cadence
           WHERE social_account_id = fb) = 'story_job_in_flight',
    'S6b a first guard deferral records its reason';
END;
$guard$;

-- ---------------------------------------------------------------------------
-- S7. The row disappears with its account.
-- ---------------------------------------------------------------------------
DO $cascade$
DECLARE
  fb uuid := 'c0de0011-0000-4000-8000-000000000011';
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.meta_protected_refresh_cadence
                   WHERE social_account_id = fb),
    'S7 a cadence row exists before the account is deleted';
  DELETE FROM public.social_accounts WHERE id = fb;
  ASSERT NOT EXISTS (SELECT 1 FROM public.meta_protected_refresh_cadence
                       WHERE social_account_id = fb),
    'S7 deleting the account removes its cadence row';
END;
$cascade$;

RESET ROLE;
ROLLBACK;
\echo === meta_protected_refresh_cadence: ALL CHECKS PASSED ===
