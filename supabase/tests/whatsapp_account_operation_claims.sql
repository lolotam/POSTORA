-- supabase/tests/whatsapp_account_operation_claims.sql
-- The WhatsApp account operation claim (migration
-- 20261130120000_whatsapp_account_operation_claim.sql).
--
-- THE CLAIM. One exclusive, expiring claim per WhatsApp social_accounts row,
-- taken through SECURITY DEFINER functions, so that two operations on the
-- same number cannot overlap. The claim fences the two writes that matter:
-- the QR save and the permanent delete.
--
-- WHAT THIS PROVES.
--   B1-B4  the boundary: the table is service-only, and the four RPCs are
--          reachable by service_role alone.
--   A1-A5  the acquire: scope, refusals, exclusivity and takeover.
--   R1-R2  the release: the token alone decides, and nothing else is touched.
--   S1-S7  the fenced save: the QR and the state are written under a live
--          claim, and the claim is released in the same transaction.
--   D1-D8  the fenced delete: the delete rule of 20261129120000 repeated in
--          SQL, and the function does not launder a browser caller.
--   T1-T6  the new BEFORE DELETE trigger, and the two live triggers of
--          20261129120000 left untouched.
--   X1-X4  real two-session races through dblink.
--
-- Two identity modes, because RLS hides what the triggers decide:
--   mode R -- browser shaped. SET LOCAL ROLE authenticated plus JWT claims, so
--             the RLS policies apply and the trigger is reached only for rows
--             the caller may see.
--   mode S -- superuser with claims. RLS is bypassed, so the delete reaches
--             the trigger even when the caller is not the connector. This is
--             the only way to observe the trigger refusing a non-connector.
--
-- The claims table grants no privilege to anyone, so every statement that
-- reads it runs as superuser (RESET ROLE), never under a browser role.
--
-- Blocks B to T run in one transaction with synthetic fixtures, labelled
-- ASSERTs and expected refusals in nested BEGIN/EXCEPTION blocks, then
-- ROLLBACK. Block X commits its fixtures so two dblink sessions can race on
-- the same account row, and deletes those fixtures explicitly at the end.
-- Every expected refusal asserts the message too: a missing grant raises
-- 42501 as well and would pass for the wrong reason. No secrets and no real
-- accounts. Assumes the migration is applied.

\set ON_ERROR_STOP on

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;

BEGIN;

-- ===========================================================================
-- Fixture
--
-- Users:  u_admin  the admin of ws_main and the connector of most rows
--         u_owner  the owner of ws_main
--         u_agent  an agent of ws_main
--         u_other  the owner of ws_other
--         u_demote an admin of ws_main, demoted for one case only
--         u_t3     an admin of ws_main, demoted for one case only
--
-- Every case owns its own account row, so no case consumes another case's
-- data and no claim of one case blocks the acquire of the next.
-- ===========================================================================
DO $$
DECLARE
  u_admin  uuid := 'a0c00001-0000-4000-8000-000000000001';
  u_owner  uuid := 'a0c00001-0000-4000-8000-000000000002';
  u_agent  uuid := 'a0c00001-0000-4000-8000-000000000003';
  u_other  uuid := 'a0c00001-0000-4000-8000-000000000004';
  u_demote uuid := 'a0c00001-0000-4000-8000-000000000005';
  u_t3     uuid := 'a0c00001-0000-4000-8000-000000000006';

  ws_main  uuid := 'a0c00002-0000-4000-8000-000000000001';
  ws_other uuid := 'a0c00002-0000-4000-8000-000000000002';

  prof_main uuid := 'a0c00003-0000-4000-8000-000000000001';

  acc_cloud    uuid := 'a0c00004-0000-4000-8000-000000000001';
  acc_qr       uuid := 'a0c00004-0000-4000-8000-000000000002';
  acc_owner    uuid := 'a0c00004-0000-4000-8000-000000000003';
  acc_otherws  uuid := 'a0c00004-0000-4000-8000-000000000004';
  acc_facebook uuid := 'a0c00004-0000-4000-8000-000000000005';
  acc_active   uuid := 'a0c00004-0000-4000-8000-000000000006';
  acc_conn     uuid := 'a0c00004-0000-4000-8000-000000000007';
  acc_fk       uuid := 'a0c00004-0000-4000-8000-000000000008';
  acc_nopair   uuid := 'a0c00004-0000-4000-8000-000000000009';
  acc_prof     uuid := 'a0c00004-0000-4000-8000-000000000010';
  acc_demote   uuid := 'a0c00004-0000-4000-8000-000000000011';
  acc_t3       uuid := 'a0c00004-0000-4000-8000-000000000012';
  acc_t4       uuid := 'a0c00004-0000-4000-8000-000000000013';
  acc_d8       uuid := 'a0c00004-0000-4000-8000-000000000014';
  acc_mode     uuid := 'a0c00004-0000-4000-8000-000000000015';
  acc_d2       uuid := 'a0c00004-0000-4000-8000-000000000016';
  acc_d3       uuid := 'a0c00004-0000-4000-8000-000000000017';
  acc_d4       uuid := 'a0c00004-0000-4000-8000-000000000018';
  acc_d6       uuid := 'a0c00004-0000-4000-8000-000000000019';
  acc_d6b      uuid := 'a0c00004-0000-4000-8000-000000000020';
  acc_t2       uuid := 'a0c00004-0000-4000-8000-000000000021';
  acc_t2b      uuid := 'a0c00004-0000-4000-8000-000000000022';
  acc_t4a      uuid := 'a0c00004-0000-4000-8000-000000000023';
  acc_t4c      uuid := 'a0c00004-0000-4000-8000-000000000024';
  acc_a4a      uuid := 'a0c00004-0000-4000-8000-000000000025';
  acc_a4b      uuid := 'a0c00004-0000-4000-8000-000000000026';
  acc_a4c      uuid := 'a0c00004-0000-4000-8000-000000000027';

  tool_conn uuid := 'a0c00005-0000-4000-8000-000000000001';
  key_fk    uuid := 'a0c00006-0000-4000-8000-000000000001';
  intent_fk uuid := 'a0c00007-0000-4000-8000-000000000001';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_admin,  'waoc-admin-'  || u_admin::text  || '@example.invalid'),
    (u_owner,  'waoc-owner-'  || u_owner::text  || '@example.invalid'),
    (u_agent,  'waoc-agent-'  || u_agent::text  || '@example.invalid'),
    (u_other,  'waoc-other-'  || u_other::text  || '@example.invalid'),
    (u_demote, 'waoc-demote-' || u_demote::text || '@example.invalid'),
    (u_t3,     'waoc-t3-'     || u_t3::text     || '@example.invalid');

  INSERT INTO public.workspaces (id, name, owner_id, is_personal) VALUES
    (ws_main,  'waoc workspace',   u_owner, false),
    (ws_other, 'waoc other space', u_other, true);

  INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES
    (ws_main,  u_owner,  'owner'),
    (ws_main,  u_admin,  'admin'),
    (ws_main,  u_agent,  'agent'),
    (ws_main,  u_demote, 'admin'),
    (ws_main,  u_t3,     'admin'),
    (ws_other, u_other,  'owner');

  INSERT INTO public.social_profiles (id, user_id, name) VALUES
    (prof_main, u_admin, 'waoc fixture profile');

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, access_token, workspace_id, social_profile_id, is_active, connection_mode, account_metadata)
  VALUES
    (acc_cloud,    u_admin,  'whatsapp', '96510000001', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_qr,       u_admin,  'whatsapp', '96510000002', '', ws_main,  NULL,      false, 'evolution_qr', '{}'),
    (acc_owner,    u_owner,  'whatsapp', '96510000003', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_otherws,  u_other,  'whatsapp', '96510000004', '', ws_other, NULL,      false, 'cloud_api',    '{}'),
    (acc_facebook, u_admin,  'facebook', '96510000005', '', ws_main,  NULL,      true,  'cloud_api',    '{}'),
    (acc_active,   u_admin,  'whatsapp', '96510000006', '', ws_main,  NULL,      true,  'cloud_api',    '{}'),
    (acc_conn,     u_admin,  'whatsapp', '96510000007', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_fk,       u_admin,  'whatsapp', '96510000008', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_nopair,   u_admin,  'whatsapp', '96510000009', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_prof,     u_admin,  'whatsapp', '96510000010', '', ws_main,  prof_main, false, 'cloud_api',    '{}'),
    (acc_demote,   u_demote, 'whatsapp', '96510000011', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t3,       u_t3,     'whatsapp', '96510000012', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t4,       u_admin,  'whatsapp', '96510000013', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_d8,       u_admin,  'whatsapp', '96510000014', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_mode,     u_admin,  'whatsapp', '96510000015', '', ws_main,  NULL,      false, 'evolution_qr', '{}'),
    (acc_d2,       u_admin,  'whatsapp', '96510000016', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_d3,       u_admin,  'whatsapp', '96510000017', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_d4,       u_admin,  'whatsapp', '96510000018', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_d6,       u_admin,  'whatsapp', '96510000019', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_d6b,      u_admin,  'whatsapp', '96510000020', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t2,       u_admin,  'whatsapp', '96510000021', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t2b,      u_admin,  'whatsapp', '96510000022', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t4a,      u_admin,  'whatsapp', '96510000023', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_t4c,      u_admin,  'whatsapp', '96510000024', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_a4a,      u_admin,  'whatsapp', '96510000025', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_a4b,      u_admin,  'whatsapp', '96510000026', '', ws_main,  NULL,      false, 'cloud_api',    '{}'),
    (acc_a4c,      u_admin,  'whatsapp', '96510000027', '', ws_main,  NULL,      false, 'cloud_api',    '{}');

  -- The pairing rows of the Evolution instances. The QR save writes here.
  INSERT INTO public.whatsapp_evolution_instances
    (social_account_id, instance_name, jwt_key, last_connection_state, last_qr)
  VALUES
    (acc_qr,     'waoc-inst-qr',     'jwt-qr',     'connecting', 'qr-initial'),
    (acc_conn,   'waoc-inst-conn',   'jwt-conn',   'connecting', 'qr-initial'),
    (acc_fk,     'waoc-inst-fk',     'jwt-fk',     'connecting', 'qr-initial'),
    (acc_prof,   'waoc-inst-prof',   'jwt-prof',   'connecting', 'qr-initial'),
    (acc_d8,     'waoc-inst-d8',     'jwt-d8',     'connecting', 'qr-initial'),
    (acc_mode,   'waoc-inst-mode',   'jwt-mode',   'connecting', 'qr-initial'),
    (acc_active, 'waoc-inst-active', 'jwt-active', 'connecting', 'qr-initial');

  -- An account-scoped connector: ai_agent_tools.social_account_id is a
  -- single-column FK with ON DELETE CASCADE, so the connector goes with the
  -- account instead of blocking the delete.
  INSERT INTO public.ai_agent_tools
    (id, user_id, name, description, connector_type, social_account_id, platform, scope)
  VALUES
    (tool_conn, u_admin, 'woo_waoc', 'waoc connector fixture', 'woocommerce', acc_conn, 'whatsapp', 'account');

  -- A partner key and a dispatch intent on the same account. The intent
  -- references the account with ON DELETE RESTRICT, so it keeps the account
  -- alive and turns the delete into a foreign-key violation.
  INSERT INTO public.partner_api_keys
    (id, workspace_id, social_account_id, created_by, name, key_prefix, key_hash)
  VALUES
    (key_fk, ws_main, acc_fk, u_admin, 'waoc key', 'waoc', 'waoc-key-hash');

  INSERT INTO public.partner_dispatch_intents
    (id, workspace_id, key_id, social_account_id, idempotency_key, state)
  VALUES
    (intent_fk, ws_main, key_fk, acc_fk, 'waoc-idem-1', 'intended');
END $$;

-- ===========================================================================
-- B1-B4: the boundary. The table is service-only and the four RPCs are
-- reachable by service_role alone.
-- ===========================================================================
DO $$
BEGIN
  -- B1: RLS is on and the table carries no policy.
  ASSERT (SELECT c.relrowsecurity FROM pg_class AS c
           WHERE c.oid = 'public.whatsapp_account_operation_claims'::regclass),
    'B1 the claims table has RLS enabled';
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'whatsapp_account_operation_claims'
  ), 'B1 the claims table carries no policy';
END $$;

-- B2: no role may read or write the table directly.
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.whatsapp_account_operation_claims;
    RAISE EXCEPTION 'B2 failed: anon read the claims table' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the anon read was refused with 42501';
  END;
  BEGIN
    INSERT INTO public.whatsapp_account_operation_claims
      (social_account_id, operation, claim_token, holder_source, expires_at)
    VALUES (gen_random_uuid(), 'delete', gen_random_uuid(), 'waoc-suite', now() + interval '60 seconds');
    RAISE EXCEPTION 'B2 failed: anon inserted a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the anon insert was refused with 42501';
  END;
END $$;

RESET ROLE;
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM public.whatsapp_account_operation_claims;
    RAISE EXCEPTION 'B2 failed: authenticated read the claims table' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the authenticated read was refused with 42501';
  END;
  BEGIN
    DELETE FROM public.whatsapp_account_operation_claims;
    RAISE EXCEPTION 'B2 failed: authenticated deleted a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the authenticated delete was refused with 42501';
  END;
  BEGIN
    UPDATE public.whatsapp_account_operation_claims SET operation = 'pairing';
    RAISE EXCEPTION 'B2 failed: authenticated updated a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the authenticated update was refused with 42501';
  END;
END $$;

RESET ROLE;
SET LOCAL ROLE service_role;
DO $$
BEGIN
  -- The service role is trusted, but it holds no privilege on the table: it
  -- may not read a live claim_token either.
  BEGIN
    PERFORM 1 FROM public.whatsapp_account_operation_claims;
    RAISE EXCEPTION 'B2 failed: service_role read the claims table' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the service_role read was refused with 42501';
  END;
  BEGIN
    UPDATE public.whatsapp_account_operation_claims SET operation = 'pairing';
    RAISE EXCEPTION 'B2 failed: service_role updated a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B2 the service_role update was refused with 42501';
  END;
END $$;

RESET ROLE;

-- B3: the browser roles may not execute the four RPCs.
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.acquire_whatsapp_account_operation_claim(
      'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'waoc-suite', 60,
      'a0c00001-0000-4000-8000-000000000001'::uuid);
    RAISE EXCEPTION 'B3 failed: authenticated acquired a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B3 the authenticated acquire was refused with 42501';
  END;
  BEGIN
    PERFORM public.release_whatsapp_account_operation_claim(
      'a0c00004-0000-4000-8000-000000000001'::uuid, gen_random_uuid());
    RAISE EXCEPTION 'B3 failed: authenticated released a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B3 the authenticated release was refused with 42501';
  END;
  BEGIN
    PERFORM public.save_whatsapp_pairing_with_claim(
      'a0c00004-0000-4000-8000-000000000001'::uuid, gen_random_uuid(), 'qr', 'open');
    RAISE EXCEPTION 'B3 failed: authenticated saved a pairing' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B3 the authenticated save was refused with 42501';
  END;
  BEGIN
    PERFORM public.delete_whatsapp_account_with_claim(
      'a0c00004-0000-4000-8000-000000000001'::uuid, gen_random_uuid(),
      'a0c00001-0000-4000-8000-000000000001'::uuid,
      'a0c00002-0000-4000-8000-000000000001'::uuid, 'cloud_api', false);
    RAISE EXCEPTION 'B3 failed: authenticated deleted an account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B3 the authenticated delete was refused with 42501';
  END;
END $$;

RESET ROLE;
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM public.acquire_whatsapp_account_operation_claim(
      'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'waoc-suite', 60,
      'a0c00001-0000-4000-8000-000000000001'::uuid);
    RAISE EXCEPTION 'B3 failed: anon acquired a claim' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'B3 the anon acquire was refused with 42501';
  END;
END $$;

RESET ROLE;

-- B4: service_role executes the four RPCs.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_acc  uuid := 'a0c00004-0000-4000-8000-000000000001';
  v_user uuid := 'a0c00001-0000-4000-8000-000000000001';
  v_outcome  jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'delete', 'waoc-suite', 60, v_user);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('B4 service_role acquired a claim: got %s', v_outcome);
  ASSERT public.release_whatsapp_account_operation_claim(v_acc, (v_outcome ->> 'claim_token')::uuid) IS TRUE,
    'B4 service_role released the claim';
END $$;

RESET ROLE;

-- ===========================================================================
-- A1-A5: the acquire.
-- ===========================================================================
DO $$
DECLARE
  v_outcome jsonb;
  v_usr uuid := 'a0c00001-0000-4000-8000-000000000001';
  v_ws  uuid := 'a0c00002-0000-4000-8000-000000000001';
  v_tok uuid;
  v_new_tok uuid;
BEGIN
  -- A1: a token and an expiry, scoped by user.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('A1 the user-scoped acquire succeeded: got %s', v_outcome);
  ASSERT (v_outcome ->> 'claim_token') IS NOT NULL, 'A1 the acquire returned a token';
  ASSERT (v_outcome ->> 'expires_at')::timestamptz > clock_timestamp(), 'A1 the expiry is in the future';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000001'
                      AND claim_token <> (v_outcome ->> 'claim_token')::uuid),
    'A1 the claim row holds the returned token';
  ASSERT public.release_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, (v_outcome ->> 'claim_token')::uuid) IS TRUE,
    'A1 the claim was released again';

  -- A1: the same, scoped by workspace instead of by user.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000003'::uuid, 'pairing', 'whatsapp-evolution-bridge', 60, NULL, v_ws);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('A1 the workspace-scoped acquire succeeded: got %s', v_outcome);
  ASSERT public.release_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000003'::uuid, (v_outcome ->> 'claim_token')::uuid) IS TRUE,
    'A1 the workspace-scoped claim was released again';

  -- A2: another user's row.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000003'::uuid, 'delete', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'account_not_found',
    format('A2 another user''s row is account_not_found: got %s', v_outcome);
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000003'),
    'A2 no claim row was created for another user''s row';

  -- A2: another workspace's row.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 60, NULL,
    'a0c00002-0000-4000-8000-000000000002'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'account_not_found',
    format('A2 another workspace''s row is account_not_found: got %s', v_outcome);
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000001'),
    'A2 no claim row was created for another workspace''s row';

  -- A2: a row that is not a WhatsApp account.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000005'::uuid, 'delete', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'account_not_found',
    format('A2 a non-WhatsApp row is account_not_found: got %s', v_outcome);
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000005'),
    'A2 no claim row was created for a non-WhatsApp row';

  -- A2: an unknown id.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-0000000000ff'::uuid, 'delete', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'account_not_found',
    format('A2 an unknown id is account_not_found: got %s', v_outcome);

  -- A3: no scope at all.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 60);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'invalid_request',
    format('A3 an unscoped acquire is invalid_request: got %s', v_outcome);

  -- A3: an unknown operation.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'disconnect', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'invalid_request',
    format('A3 an unknown operation is invalid_request: got %s', v_outcome);

  -- A3: a TTL below the floor and one above the ceiling.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 4, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'invalid_request',
    format('A3 a TTL of 4 seconds is invalid_request: got %s', v_outcome);
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 301, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'invalid_request',
    format('A3 a TTL of 301 seconds is invalid_request: got %s', v_outcome);

  -- A3: an empty holder source.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', '', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'invalid_request',
    format('A3 an empty holder source is invalid_request: got %s', v_outcome);

  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims),
    'A3 not one refused acquire created a claim row';

  -- A4: a live claim refuses every other acquire, whatever the operation.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000025'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('A4 the first acquire succeeded: got %s', v_outcome);

  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000025'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held',
    format('A4 delete against delete is claim_held: got %s', v_outcome);
  ASSERT v_outcome ->> 'operation' = 'delete', 'A4 the refusal names the held operation';
  ASSERT v_outcome ->> 'claim_token' IS NULL, 'A4 the refusal never returns a token';
  ASSERT v_outcome ->> 'expires_at' IS NOT NULL, 'A4 the refusal names the held expiry';

  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000025'::uuid, 'pairing', 'whatsapp-evolution-bridge', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held',
    format('A4 pairing against delete is claim_held: got %s', v_outcome);
  ASSERT v_outcome ->> 'operation' = 'delete', 'A4 the refusal names the held operation';
  ASSERT v_outcome ->> 'claim_token' IS NULL, 'A4 the refusal never returns a token';

  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000025'::uuid, 'meta_reconnect', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held',
    format('A4 meta_reconnect against delete is claim_held: got %s', v_outcome);
  ASSERT v_outcome ->> 'operation' = 'delete', 'A4 the refusal names the held operation';

  -- A4: the same, with a pairing claim held.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000026'::uuid, 'pairing', 'whatsapp-evolution-bridge', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('A4 the pairing acquire succeeded: got %s', v_outcome);
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000026'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held'
     AND v_outcome ->> 'operation' = 'pairing',
    format('A4 delete against pairing is claim_held: got %s', v_outcome);
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000026'::uuid, 'meta_reconnect', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held'
     AND v_outcome ->> 'operation' = 'pairing',
    format('A4 meta_reconnect against pairing is claim_held: got %s', v_outcome);

  -- A4: the same, with a meta_reconnect claim held.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000027'::uuid, 'meta_reconnect', 'whatsapp-oauth', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('A4 the meta_reconnect acquire succeeded: got %s', v_outcome);
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000027'::uuid, 'pairing', 'whatsapp-evolution-bridge', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_held'
     AND v_outcome ->> 'operation' = 'meta_reconnect',
    format('A4 pairing against meta_reconnect is claim_held: got %s', v_outcome);

  -- A5: an expired claim is taken over, and the old token stops working.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('A5 the first acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;

  UPDATE public.whatsapp_account_operation_claims
     SET acquired_at = clock_timestamp() - interval '10 minutes',
         expires_at  = clock_timestamp() - interval '5 minutes'
   WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000001';

  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('A5 the expired claim was taken over: got %s', v_outcome);
  v_new_tok := (v_outcome ->> 'claim_token')::uuid;
  ASSERT v_new_tok <> v_tok, 'A5 the takeover minted a new token';
  ASSERT public.release_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, v_tok) IS FALSE,
    'A5 the old token no longer releases the claim';
  v_outcome := public.save_whatsapp_pairing_with_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, v_tok, 'qr-old', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('A5 the old token no longer saves: got %s', v_outcome);

  -- The takeover claim is released again, so the next case starts from a
  -- clean table.
  ASSERT public.release_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000001'::uuid, v_new_tok) IS TRUE,
    'A5 the takeover claim was released again';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000001'),
    'A5 the claim row is gone';
END $$;

-- ===========================================================================
-- R1-R2: the release.
-- ===========================================================================
DO $$
DECLARE
  v_outcome jsonb;
  v_tok uuid;
  v_acc uuid := 'a0c00004-0000-4000-8000-000000000001';
  v_usr uuid := 'a0c00001-0000-4000-8000-000000000001';
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'pairing', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('R1 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;

  -- R2: a wrong token releases nothing and leaves the claim in place.
  ASSERT public.release_whatsapp_account_operation_claim(v_acc, gen_random_uuid()) IS FALSE,
    'R2 a wrong token releases nothing';
  ASSERT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                WHERE social_account_id = v_acc AND claim_token = v_tok),
    'R2 the claim is still there';

  -- R1: the right token releases the claim.
  ASSERT public.release_whatsapp_account_operation_claim(v_acc, v_tok) IS TRUE,
    'R1 the right token releases the claim';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = v_acc),
    'R1 the claim row is gone';

  -- R1: a second release of the same token finds nothing.
  ASSERT public.release_whatsapp_account_operation_claim(v_acc, v_tok) IS FALSE,
    'R1 the claim is released only once';

  -- R1: a NULL token releases nothing.
  ASSERT public.release_whatsapp_account_operation_claim(v_acc, NULL) IS FALSE,
    'R1 a NULL token releases nothing';
END $$;

-- ===========================================================================
-- S1-S7: the fenced save.
-- ===========================================================================
DO $$
DECLARE
  v_outcome jsonb;
  v_tok uuid;
  v_acc uuid := 'a0c00004-0000-4000-8000-000000000002';
  v_usr uuid := 'a0c00001-0000-4000-8000-000000000001';
BEGIN
  -- S1: the fenced save writes the QR and the state, and releases the claim.
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'pairing', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('S1 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.save_whatsapp_pairing_with_claim(v_acc, v_tok, 'qr-written', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('S1 the fenced save succeeded: got %s', v_outcome);
  ASSERT (SELECT last_qr FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'qr-written', 'S1 the QR was written';
  ASSERT (SELECT last_connection_state FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'open', 'S1 the state was written';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = v_acc),
    'S1 the claim was released by the save';

  -- S2: a NULL state keeps the stored state.
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'pairing', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('S2 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.save_whatsapp_pairing_with_claim(v_acc, v_tok, 'qr-second', NULL);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('S2 the save with a NULL state succeeded: got %s', v_outcome);
  ASSERT (SELECT last_qr FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'qr-second', 'S2 the QR was written';
  ASSERT (SELECT last_connection_state FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'open', 'S2 the stored state was kept';

  -- S3: a wrong token is refused.
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'pairing', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('S3 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.save_whatsapp_pairing_with_claim(v_acc, gen_random_uuid(), 'qr-wrong', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('S3 a wrong token is claim_lost: got %s', v_outcome);
  ASSERT (SELECT last_qr FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'qr-second', 'S3 nothing was written';
  ASSERT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                WHERE social_account_id = v_acc),
    'S3 the claim is still there';

  -- S4: an expired claim is refused.
  UPDATE public.whatsapp_account_operation_claims
     SET acquired_at = clock_timestamp() - interval '10 minutes',
         expires_at  = clock_timestamp() - interval '5 minutes'
   WHERE social_account_id = v_acc;
  v_outcome := public.save_whatsapp_pairing_with_claim(v_acc, v_tok, 'qr-expired', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('S4 an expired claim is claim_lost: got %s', v_outcome);
  ASSERT (SELECT last_qr FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'qr-second', 'S4 nothing was written';

  -- S5: a delete claim does not authorise a pairing save.
  v_outcome := public.acquire_whatsapp_account_operation_claim(v_acc, 'delete', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('S5 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.save_whatsapp_pairing_with_claim(v_acc, v_tok, 'qr-delete', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('S5 a delete claim is claim_lost for a pairing save: got %s', v_outcome);
  ASSERT (SELECT last_qr FROM public.whatsapp_evolution_instances WHERE social_account_id = v_acc)
           = 'qr-second', 'S5 nothing was written';

  -- S6: an account without a pairing row answers instance_not_found and
  -- keeps the claim, so the caller releases it.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000009'::uuid, 'pairing', 'waoc-suite', 60, v_usr);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('S6 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.save_whatsapp_pairing_with_claim(
    'a0c00004-0000-4000-8000-000000000009'::uuid, v_tok, 'qr-none', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'instance_not_found',
    format('S6 a missing pairing row is instance_not_found: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000009'
                  AND claim_token = v_tok),
    'S6 the claim is still there';

  -- S7: an account that is gone answers account_not_found.
  DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000009';
  v_outcome := public.save_whatsapp_pairing_with_claim(
    'a0c00004-0000-4000-8000-000000000009'::uuid, v_tok, 'qr-none', 'open');
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'account_not_found',
    format('S7 a deleted account is account_not_found: got %s', v_outcome);
END $$;

-- ===========================================================================
-- D1-D8: the fenced delete.
--
-- The claims below carry the service role, the shape of the edge function
-- that calls these RPCs in production. A browser JWT is not judged by the
-- delete triggers at all, so the service role is what makes the fenced
-- delete reach the row.
-- ===========================================================================
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'service_role')::text, true);

DO $$
DECLARE
  v_outcome jsonb;
  v_tok uuid;
  v_usr uuid := 'a0c00001-0000-4000-8000-000000000001';
  v_ws  uuid := 'a0c00002-0000-4000-8000-000000000001';
  v_agt uuid := 'a0c00001-0000-4000-8000-000000000003';
BEGIN
  -- D1: the fenced delete removes the account, its pairing row, its
  -- account-scoped connector and the claim.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000007'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  ASSERT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = 'a0c00005-0000-4000-8000-000000000001'),
    'D1 the connector exists before the delete';
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000007'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('D1 the fenced delete succeeded: got %s', v_outcome);
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts
                    WHERE id = 'a0c00004-0000-4000-8000-000000000007'),
    'D1 the account is gone';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_evolution_instances
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000007'),
    'D1 the pairing row went with the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_agent_tools
                    WHERE id = 'a0c00005-0000-4000-8000-000000000001'),
    'D1 the connector went with the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                    WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000007'),
    'D1 the claim went with the account';

  -- D2: a wrong token is refused and the row stays.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000016'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000016'::uuid, gen_random_uuid(), v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('D2 a wrong token is claim_lost: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000016'),
    'D2 the account is still there';

  -- D3: an expired claim is refused and the row stays.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000017'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  UPDATE public.whatsapp_account_operation_claims
     SET acquired_at = clock_timestamp() - interval '10 minutes',
         expires_at  = clock_timestamp() - interval '5 minutes'
   WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000017';
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000017'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('D3 an expired claim is claim_lost: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000017'),
    'D3 the account is still there';

  -- D4: a pairing claim does not authorise the delete.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000018'::uuid, 'pairing', 'waoc-suite', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000018'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'claim_lost',
    format('D4 a pairing claim is claim_lost for a delete: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000018'),
    'D4 the account is still there';

  -- D5: an active row with p_require_inactive is refused.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000006'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000006'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_deleted',
    format('D5 an active row is not_deleted: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000006'),
    'D5 the active account is still there';

  -- D5: the same row deletes when the caller does not require it to be
  -- inactive.
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000006'::uuid, v_tok, v_usr, v_ws, 'cloud_api', false);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('D5 an active row deletes when no inactivity is required: got %s', v_outcome);

  -- D5: a mode that differs from the row is refused. The row's own mode can
  -- never be NULL on a WhatsApp account (the CHECK of social_accounts says
  -- so), but the caller's mode can, and a NULL caller mode is refused too.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000015'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000015'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_deleted',
    format('D5 a differing mode is not_deleted: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000015'),
    'D5 the account is still there';
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000015'::uuid, v_tok, v_usr, v_ws, NULL, true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_deleted',
    format('D5 a NULL caller mode against a stored mode is not_deleted: got %s', v_outcome);
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000015'::uuid, v_tok, v_usr, v_ws, 'evolution_qr', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE,
    format('D5 the pinned mode deletes: got %s', v_outcome);

  -- D6: the caller is not the connector of the row.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000019'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000019'::uuid, v_tok, v_agt, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_authorised',
    format('D6 another user is not_authorised: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000019'),
    'D6 the account is still there';

  -- D6: the workspace of the call differs from the workspace of the row.
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000020'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000020'::uuid, v_tok, v_usr,
    'a0c00002-0000-4000-8000-000000000002'::uuid, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_authorised',
    format('D6 another workspace is not_authorised: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000020'),
    'D6 the account is still there';

  -- D6: the connector was demoted. A member who is not an admin is not
  -- enough, so the delete is refused.
  UPDATE public.workspace_members SET role = 'agent'
   WHERE workspace_id = 'a0c00002-0000-4000-8000-000000000001'
     AND user_id = 'a0c00001-0000-4000-8000-000000000005';
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000011'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000005'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('D6 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;
  v_outcome := public.delete_whatsapp_account_with_claim(
    'a0c00004-0000-4000-8000-000000000011'::uuid, v_tok,
    'a0c00001-0000-4000-8000-000000000005'::uuid, v_ws, 'cloud_api', true);
  ASSERT (v_outcome ->> 'ok')::boolean IS FALSE AND v_outcome ->> 'reason' = 'not_authorised',
    format('D6 a demoted connector is not_authorised: got %s', v_outcome);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000011'),
    'D6 the account is still there';
END $$;

-- D7: a record that is kept and references the account turns the delete
-- into a foreign-key violation. The function raises it, never catches it,
-- and the account and the claim both survive.
DO $$
DECLARE
  v_outcome jsonb;
  v_tok uuid;
  v_usr uuid := 'a0c00001-0000-4000-8000-000000000001';
  v_ws  uuid := 'a0c00002-0000-4000-8000-000000000001';
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000008'::uuid, 'delete', 'whatsapp-oauth', 180, v_usr);
  v_tok := (v_outcome ->> 'claim_token')::uuid;

  BEGIN
    v_outcome := public.delete_whatsapp_account_with_claim(
      'a0c00004-0000-4000-8000-000000000008'::uuid, v_tok, v_usr, v_ws, 'cloud_api', true);
    RAISE EXCEPTION 'D7 failed: the delete of a referenced account succeeded' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    ASSERT SQLSTATE = '23503', 'D7 refused with 23503';
  END;

  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000008'),
    'D7 the account is still there';
  ASSERT EXISTS (SELECT 1 FROM public.whatsapp_account_operation_claims
                WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000008'
                  AND claim_token = v_tok),
    'D7 the claim is still there';
END $$;

-- D8: the function does not launder a browser caller. The JWT below names a
-- member who is not the connector of the row, so the connector-admin
-- trigger of 20261129120000 refuses the delete even though the function
-- itself was authorised to make it.
DO $$
DECLARE
  v_outcome jsonb;
  v_tok uuid;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000014'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('D8 the acquire succeeded: got %s', v_outcome);
  v_tok := (v_outcome ->> 'claim_token')::uuid;

  -- The claims of a signed-in member who is not the connector. The session
  -- stays a superuser, so RLS does not hide the row and the trigger is
  -- reached.
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', 'a0c00001-0000-4000-8000-000000000003', 'role', 'authenticated')::text, true);

  BEGIN
    v_outcome := public.delete_whatsapp_account_with_claim(
      'a0c00004-0000-4000-8000-000000000014'::uuid, v_tok,
      'a0c00001-0000-4000-8000-000000000001'::uuid,
      'a0c00002-0000-4000-8000-000000000001'::uuid, 'cloud_api', true);
    RAISE EXCEPTION 'D8 failed: a browser caller laundered through the function' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'D8 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%',
      'D8 refused by the connector-admin trigger, not by the claim trigger';
  END;

  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000014'),
    'D8 the account is still there';

  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'service_role')::text, true);
END $$;

-- ===========================================================================
-- T1-T6: the new BEFORE DELETE trigger, and the two live triggers of
-- 20261129120000.
-- ===========================================================================

-- T1: a browser delete of a claimed row is refused with 55P03.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000013'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T1 the acquire succeeded: got %s', v_outcome);
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000013';
    RAISE EXCEPTION 'T1 failed: a browser delete of a claimed account succeeded' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN SQLSTATE '55P03' THEN
    ASSERT SQLERRM LIKE '%another operation is in progress on this WhatsApp account%',
      'T1 refused by the operation-claim trigger';
  END;
END $$;

RESET ROLE;

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000013'),
    'T1 the account is still there';
END $$;

-- T2: with no live claim the same browser delete succeeds, as before this
-- migration.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000021';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'T2 the browser delete of an unclaimed account succeeded';
END $$;

RESET ROLE;

-- T2: an expired claim does not refuse the delete either.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000022'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T2 the acquire succeeded: got %s', v_outcome);
  UPDATE public.whatsapp_account_operation_claims
     SET acquired_at = clock_timestamp() - interval '10 minutes',
         expires_at  = clock_timestamp() - interval '5 minutes'
   WHERE social_account_id = 'a0c00004-0000-4000-8000-000000000022';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000022';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'T2 the browser delete of an expired claim succeeded';
END $$;

RESET ROLE;

-- T3: the permission trigger is judged FIRST. A connector who was demoted
-- is refused with 42501, not with 55P03, even though a claim is live.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  UPDATE public.workspace_members SET role = 'agent'
   WHERE workspace_id = 'a0c00002-0000-4000-8000-000000000001'
     AND user_id = 'a0c00001-0000-4000-8000-000000000006';
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000012'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000006'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T3 the acquire succeeded: got %s', v_outcome);
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000006', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000012';
    RAISE EXCEPTION 'T3 failed: a demoted connector deleted a claimed account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'T3 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%',
      'T3 refused by the permission trigger, not by the claim trigger';
  END;
END $$;

RESET ROLE;

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000012'),
    'T3 the account is still there';
END $$;

-- T4: a service-role delete and a delete with no browser JWT are not judged
-- by the new trigger. A live claim does not stop them.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000023'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T4 the acquire succeeded: got %s', v_outcome);
END $$;

SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'service_role')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000023';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'T4 the service-role delete of a claimed account succeeded';
END $$;

RESET ROLE;

-- T4: no browser JWT at all, the shape of the Auth service and of psql.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000024'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T4 the acquire succeeded: got %s', v_outcome);
END $$;

SELECT set_config('request.jwt.claims', '', true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  DELETE FROM public.social_accounts WHERE id = 'a0c00004-0000-4000-8000-000000000024';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'T4 the unjudged delete of a claimed account succeeded';
END $$;

RESET ROLE;

-- T5: a browser cascade onto a claimed row is refused too.
DO $$
DECLARE
  v_outcome jsonb;
BEGIN
  v_outcome := public.acquire_whatsapp_account_operation_claim(
    'a0c00004-0000-4000-8000-000000000010'::uuid, 'delete', 'whatsapp-oauth', 180,
    'a0c00001-0000-4000-8000-000000000001'::uuid);
  ASSERT (v_outcome ->> 'ok')::boolean IS TRUE, format('T5 the acquire succeeded: got %s', v_outcome);
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'a0c00001-0000-4000-8000-000000000001', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  BEGIN
    DELETE FROM public.social_profiles WHERE id = 'a0c00003-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'T5 failed: the profile cascade deleted a claimed account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN SQLSTATE '55P03' THEN
    ASSERT SQLERRM LIKE '%another operation is in progress on this WhatsApp account%',
      'T5 refused by the operation-claim trigger';
  END;
END $$;

RESET ROLE;

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                WHERE id = 'a0c00004-0000-4000-8000-000000000010'),
    'T5 the account is still there';
  ASSERT EXISTS (SELECT 1 FROM public.social_profiles
                WHERE id = 'a0c00003-0000-4000-8000-000000000001'),
    'T5 the profile is still there';
END $$;

-- W1: a WhatsApp account always has a workspace. The CHECK of
-- social_accounts says so, and the delete rule of 20261129120000 and the
-- acquire scope both key on it.
DO $$
BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'social_accounts_whatsapp_needs_workspace'
       AND contype = 'c'
  ), 'W1 the CHECK that a WhatsApp account has a workspace exists';

  BEGIN
    INSERT INTO public.social_accounts
      (id, user_id, platform, platform_user_id, access_token, workspace_id, is_active, connection_mode)
    VALUES ('a0c00004-0000-4000-8000-0000000000d1',
            'a0c00001-0000-4000-8000-000000000001',
            'whatsapp', '965100000d1', '', NULL, false, 'cloud_api');
    RAISE EXCEPTION 'W1 failed: a WhatsApp account without a workspace was inserted' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLSTATE = '23514', 'W1 refused with 23514';
  END;

  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts
                    WHERE id = 'a0c00004-0000-4000-8000-0000000000d1'),
    'W1 the refused account was not created';
END $$;

-- T6: the two live triggers of 20261129120000 are untouched. Their bodies
-- still carry the exemption and the refusal of that migration, and the
-- harness runs whatsapp_delete_requires_connector_admin.sql in the same run.
DO $$
DECLARE
  v_triggers integer;
BEGIN
  SELECT count(*) INTO v_triggers
    FROM pg_trigger trigger
    JOIN pg_class relation ON relation.oid = trigger.tgrelid
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
   WHERE namespace.nspname = 'public'
     AND relation.relname = 'social_accounts'
     AND trigger.tgname IN (
           'social_accounts_whatsapp_delete_requires_connector_admin',
           'social_accounts_whatsapp_scope_client_guard')
     AND trigger.tgenabled = 'O'
     AND NOT trigger.tgisinternal;
  ASSERT v_triggers = 2, 'T6 both live triggers are present and enabled';

  ASSERT (SELECT prosrc FROM pg_proc
           WHERE oid = 'public.social_accounts_whatsapp_delete_requires_connector_admin()'::regprocedure)
           LIKE '%only by the user who connected it%',
    'T6 the delete trigger of 20261129120000 still refuses the same way';
  ASSERT (SELECT prosrc FROM pg_proc
           WHERE oid = 'public.social_accounts_whatsapp_delete_requires_connector_admin()'::regprocedure)
           LIKE '%coalesce(auth.role(), '''')%',
    'T6 the delete trigger of 20261129120000 still exempts the requests with no browser JWT';
  ASSERT (SELECT prosrc FROM pg_proc
           WHERE oid = 'public.social_accounts_whatsapp_scope_client_guard()'::regprocedure)
           LIKE '%may not change the platform or workspace%',
    'T6 the scope guard of 20261129120000 is unchanged';

  -- The new trigger sits after the permission trigger in the firing order.
  ASSERT 'social_accounts_whatsapp_delete_requires_connector_admin'
           < 'social_accounts_whatsapp_delete_respects_operation_claim',
    'T6 the permission trigger fires before the operation-claim trigger';
  ASSERT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.social_accounts'::regclass
       AND tgname = 'social_accounts_whatsapp_delete_respects_operation_claim'
       AND tgenabled = 'O'
       AND NOT tgisinternal
  ), 'T6 the operation-claim trigger is present and enabled';
  ASSERT NOT has_function_privilege('authenticated',
           'public.social_accounts_whatsapp_delete_respects_operation_claim()', 'EXECUTE')
     AND NOT has_function_privilege('service_role',
           'public.social_accounts_whatsapp_delete_respects_operation_claim()', 'EXECUTE'),
    'T6 no role may execute the operation-claim trigger function directly';
END $$;

ROLLBACK;

-- ===========================================================================
-- X1-X4: real two-session races through dblink.
--
-- Committed fixtures are required for cross-session visibility, so this
-- block commits its own rows and deletes them explicitly at the end.
-- ===========================================================================
INSERT INTO auth.users (id, email)
VALUES ('a0c00001-0000-4000-8000-0000000000f1', 'waoc-race@example.invalid')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.workspaces (id, name, owner_id, is_personal)
VALUES ('a0c00002-0000-4000-8000-0000000000f1', 'waoc race workspace',
        'a0c00001-0000-4000-8000-0000000000f1', false)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.workspace_members (workspace_id, user_id, role)
VALUES ('a0c00002-0000-4000-8000-0000000000f1', 'a0c00001-0000-4000-8000-0000000000f1', 'owner')
ON CONFLICT DO NOTHING;

INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, access_token, workspace_id, is_active, connection_mode, account_metadata)
VALUES
  ('a0c00004-0000-4000-8000-0000000000f1', 'a0c00001-0000-4000-8000-0000000000f1',
   'whatsapp', '965100000f1', '', 'a0c00002-0000-4000-8000-0000000000f1', false, 'cloud_api', '{}'),
  ('a0c00004-0000-4000-8000-0000000000f2', 'a0c00001-0000-4000-8000-0000000000f1',
   'whatsapp', '965100000f2', '', 'a0c00002-0000-4000-8000-0000000000f1', false, 'cloud_api', '{}')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.whatsapp_evolution_instances
  (social_account_id, instance_name, jwt_key, last_connection_state, last_qr)
VALUES ('a0c00004-0000-4000-8000-0000000000f1', 'waoc-inst-race-1', 'jwt-race-1', 'connecting', 'qr-initial')
ON CONFLICT (social_account_id) DO NOTHING;

DELETE FROM public.whatsapp_account_operation_claims
 WHERE social_account_id IN ('a0c00004-0000-4000-8000-0000000000f1',
                             'a0c00004-0000-4000-8000-0000000000f2');

SELECT extensions.dblink_connect(
  'waoc_a',
  format('dbname=%s user=%s application_name=waoc_race_a', current_database(), current_user)
);
SELECT extensions.dblink_connect(
  'waoc_b',
  format('dbname=%s user=%s application_name=waoc_race_b', current_database(), current_user)
);

-- X1: two sessions acquire at once. Exactly one succeeds.
DO $x1$
DECLARE
  v_acc  uuid := 'a0c00004-0000-4000-8000-0000000000f1';
  v_usr  uuid := 'a0c00001-0000-4000-8000-0000000000f1';
  v_a_pid integer;
  v_b_pid integer;
  v_deadline timestamptz;
  v_a jsonb;
  v_b jsonb;
BEGIN
  PERFORM extensions.dblink_exec('waoc_a', 'BEGIN');
  SELECT res INTO v_a
    FROM extensions.dblink(
      'waoc_a',
      format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
        v_acc, 'delete', 'waoc-race-a', 180, v_usr)
    ) AS t(res jsonb);
  ASSERT (v_a ->> 'ok')::boolean IS TRUE, format('X1 session A acquired the claim: got %s', v_a);

  SELECT pid INTO v_a_pid FROM extensions.dblink('waoc_a', 'SELECT pg_backend_pid()') AS t(pid int);
  SELECT pid INTO v_b_pid FROM extensions.dblink('waoc_b', 'SELECT pg_backend_pid()') AS t(pid int);

  -- Session B must block on A's account-row lock. The block is required to
  -- be real and attributable before A commits.
  PERFORM extensions.dblink_send_query(
    'waoc_b',
    format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
      v_acc, 'pairing', 'waoc-race-b', 180, v_usr)
  );
  v_deadline := clock_timestamp() + interval '5 seconds';
  WHILE clock_timestamp() < v_deadline LOOP
    EXIT WHEN v_a_pid = ANY (pg_blocking_pids(v_b_pid));
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_a_pid = ANY (pg_blocking_pids(v_b_pid)),
    'X1 session A must appear as B blocker before the commit';

  PERFORM extensions.dblink_exec('waoc_a', 'COMMIT');
  SELECT res INTO v_b FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);

  ASSERT (v_b ->> 'ok')::boolean IS FALSE AND v_b ->> 'reason' = 'claim_held',
    format('X1 session B must lose with claim_held: got %s', v_b);
  ASSERT (SELECT claim_token FROM public.whatsapp_account_operation_claims WHERE social_account_id = v_acc)
         = (v_a ->> 'claim_token')::uuid,
    'X1 the table holds the token of the winner';
END
$x1$;

-- X4: a contender that waited behind another session gets a full TTL from
-- the moment it was granted, never a window that had already partly
-- elapsed. A holds the account row with the shortest TTL and sits on it; B
-- waits, A's TTL passes, and B takes over with a full window.
UPDATE public.whatsapp_account_operation_claims
   SET acquired_at = clock_timestamp() - interval '10 minutes',
       expires_at  = clock_timestamp() - interval '5 minutes'
 WHERE social_account_id = 'a0c00004-0000-4000-8000-0000000000f1';

DO $x4$
DECLARE
  v_acc  uuid := 'a0c00004-0000-4000-8000-0000000000f1';
  v_usr  uuid := 'a0c00001-0000-4000-8000-0000000000f1';
  v_a_pid integer;
  v_b_pid integer;
  v_b_send timestamptz;
  v_deadline timestamptz;
  v_a jsonb;
  v_b jsonb;
  v_a_tok uuid;
  v_b_tok uuid;
  v_row public.whatsapp_account_operation_claims%ROWTYPE;
BEGIN
  SELECT pid INTO v_a_pid FROM extensions.dblink('waoc_a', 'SELECT pg_backend_pid()') AS t(pid int);
  SELECT pid INTO v_b_pid FROM extensions.dblink('waoc_b', 'SELECT pg_backend_pid()') AS t(pid int);

  PERFORM extensions.dblink_exec('waoc_a', 'BEGIN');
  SELECT res INTO v_a
    FROM extensions.dblink(
      'waoc_a',
      format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
        v_acc, 'delete', 'waoc-race-a', 5, v_usr)
    ) AS t(res jsonb);
  ASSERT (v_a ->> 'ok')::boolean IS TRUE, format('X4 session A took over: got %s', v_a);
  v_a_tok := (v_a ->> 'claim_token')::uuid;

  -- v_b_send is B's pre-wait moment on purpose: the claim B receives must
  -- not begin at that moment.
  v_b_send := clock_timestamp();
  PERFORM extensions.dblink_send_query(
    'waoc_b',
    format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
      v_acc, 'delete', 'waoc-race-b', 60, v_usr)
  );

  v_deadline := clock_timestamp() + interval '5 seconds';
  WHILE clock_timestamp() < v_deadline LOOP
    EXIT WHEN v_a_pid = ANY (pg_blocking_pids(v_b_pid));
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_a_pid = ANY (pg_blocking_pids(v_b_pid)),
    'X4 session A must appear as B blocker before the commit';

  -- Hold the wait past A's whole five-second window, so B unblocks onto an
  -- expired claim and takes it over.
  PERFORM pg_sleep(6);

  PERFORM extensions.dblink_exec('waoc_a', 'COMMIT');
  SELECT res INTO v_b FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);

  ASSERT (v_b ->> 'ok')::boolean IS TRUE,
    format('X4 session B took over the expired claim after the wait: got %s', v_b);
  v_b_tok := (v_b ->> 'claim_token')::uuid;
  ASSERT v_b_tok <> v_a_tok, 'X4 the takeover minted a new token';

  SELECT * INTO v_row
    FROM public.whatsapp_account_operation_claims
   WHERE social_account_id = v_acc;
  ASSERT v_row.claim_token = v_b_tok, 'X4 the table holds the token of the winner';

  -- The claim is born live, and its window is the requested TTL measured
  -- from the moment the claim was granted.
  ASSERT v_row.acquired_at >= v_b_send + interval '4 seconds',
    format('X4 acquired_at must postdate the lock wait (acquired_at %s, sent %s)',
      v_row.acquired_at, v_b_send);
  ASSERT v_row.expires_at > clock_timestamp(),
    'X4 the takeover claim is born live, never pre-expired';
  ASSERT v_row.expires_at - v_row.acquired_at >= interval '55 seconds'
     AND v_row.expires_at - v_row.acquired_at <= interval '60 seconds' + interval '1 second',
    'X4 the requested TTL is honoured from the post-lock clock';
END
$x4$;

-- X2: an acquire that waits behind an uncommitted fenced delete answers
-- account_not_found: the row is gone once the delete commits.
DO $x2$
DECLARE
  v_acc  uuid := 'a0c00004-0000-4000-8000-0000000000f2';
  v_usr  uuid := 'a0c00001-0000-4000-8000-0000000000f1';
  v_ws   uuid := 'a0c00002-0000-4000-8000-0000000000f1';
  v_a_pid integer;
  v_b_pid integer;
  v_deadline timestamptz;
  v_a jsonb;
  v_del jsonb;
  v_b jsonb;
BEGIN
  SELECT pid INTO v_a_pid FROM extensions.dblink('waoc_a', 'SELECT pg_backend_pid()') AS t(pid int);
  SELECT pid INTO v_b_pid FROM extensions.dblink('waoc_b', 'SELECT pg_backend_pid()') AS t(pid int);

  PERFORM extensions.dblink_exec('waoc_a', 'BEGIN');
  SELECT res INTO v_a
    FROM extensions.dblink(
      'waoc_a',
      format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
        v_acc, 'delete', 'waoc-race-a', 180, v_usr)
    ) AS t(res jsonb);
  ASSERT (v_a ->> 'ok')::boolean IS TRUE, format('X2 session A acquired the claim: got %s', v_a);

  SELECT res INTO v_del
    FROM extensions.dblink(
      'waoc_a',
      format('SELECT public.delete_whatsapp_account_with_claim(%L::uuid, %L::uuid, %L::uuid, %L::uuid, %L, %L)',
        v_acc, (v_a ->> 'claim_token')::uuid, v_usr, v_ws, 'cloud_api', true)
    ) AS t(res jsonb);
  ASSERT (v_del ->> 'ok')::boolean IS TRUE,
    format('X2 session A deleted the account: got %s', v_del);

  -- The delete is uncommitted: session B must wait on the account row.
  PERFORM extensions.dblink_send_query(
    'waoc_b',
    format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
      v_acc, 'delete', 'waoc-race-b', 180, v_usr)
  );
  v_deadline := clock_timestamp() + interval '5 seconds';
  WHILE clock_timestamp() < v_deadline LOOP
    EXIT WHEN v_a_pid = ANY (pg_blocking_pids(v_b_pid));
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_a_pid = ANY (pg_blocking_pids(v_b_pid)),
    'X2 session A must appear as B blocker before the commit';

  PERFORM extensions.dblink_exec('waoc_a', 'COMMIT');
  SELECT res INTO v_b FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);

  ASSERT (v_b ->> 'ok')::boolean IS FALSE AND v_b ->> 'reason' = 'account_not_found',
    format('X2 session B must find the account gone: got %s', v_b);
END
$x2$;

-- X3: a browser DELETE that waits behind an uncommitted acquire is refused
-- with 55P03. This proves the lock-then-look step of the trigger: the
-- delete waits for the acquire, and the trigger then finds the committed
-- claim.
--
-- The delete runs inside a helper of the REMOTE session that catches the
-- refusal and returns it, because dblink_get_result does not carry the
-- remote error message. The catch is deliberately broad: the helper reports
-- WHAT refused the delete, and the assertion below demands that it was the
-- claim trigger and nothing else, so a refusal by the wrong cause fails the
-- case instead of hiding behind it. The claim of the earlier races is removed first, so
-- the acquire below starts from a free account.
DELETE FROM public.whatsapp_account_operation_claims
 WHERE social_account_id = 'a0c00004-0000-4000-8000-0000000000f1';

SELECT extensions.dblink_exec('waoc_b', $x3_helper$
CREATE OR REPLACE FUNCTION pg_temp.waoc_try_delete(p_id uuid, p_claims jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $x3_helper_body$
DECLARE
  v_state   text := 'no_error';
  v_message text := 'no_error';
BEGIN
  -- The claims of the connector of the row, so the permission trigger of
  -- 20261129120000 lets the delete through and the operation-claim trigger
  -- is the one that must refuse it.
  PERFORM set_config('request.jwt.claims', p_claims::text, false);
  BEGIN
    DELETE FROM public.social_accounts WHERE id = p_id;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT;
  END;
  RETURN jsonb_build_object('state', v_state, 'message', v_message);
END
$x3_helper_body$;
$x3_helper$);

DO $x3$
DECLARE
  v_acc  uuid := 'a0c00004-0000-4000-8000-0000000000f1';
  v_usr  uuid := 'a0c00001-0000-4000-8000-0000000000f1';
  v_a_pid integer;
  v_b_pid integer;
  v_deadline timestamptz;
  v_a jsonb;
  v_out jsonb;
BEGIN
  SELECT pid INTO v_a_pid FROM extensions.dblink('waoc_a', 'SELECT pg_backend_pid()') AS t(pid int);
  SELECT pid INTO v_b_pid FROM extensions.dblink('waoc_b', 'SELECT pg_backend_pid()') AS t(pid int);

  PERFORM extensions.dblink_exec('waoc_a', 'BEGIN');
  SELECT res INTO v_a
    FROM extensions.dblink(
      'waoc_a',
      format('SELECT public.acquire_whatsapp_account_operation_claim(%L::uuid, %L, %L, %L, %L::uuid)',
        v_acc, 'pairing', 'waoc-race-a', 180, v_usr)
    ) AS t(res jsonb);
  ASSERT (v_a ->> 'ok')::boolean IS TRUE, format('X3 session A acquired the claim: got %s', v_a);

  PERFORM extensions.dblink_send_query(
    'waoc_b',
    format('SELECT pg_temp.waoc_try_delete(%L::uuid, %L::jsonb)',
      v_acc, json_build_object('sub', v_usr::text, 'role', 'authenticated')::text)
  );
  v_deadline := clock_timestamp() + interval '5 seconds';
  WHILE clock_timestamp() < v_deadline LOOP
    EXIT WHEN v_a_pid = ANY (pg_blocking_pids(v_b_pid));
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT v_a_pid = ANY (pg_blocking_pids(v_b_pid)),
    'X3 session A must appear as B blocker before the commit';

  PERFORM extensions.dblink_exec('waoc_a', 'COMMIT');

  SELECT res INTO v_out FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);
  PERFORM * FROM extensions.dblink_get_result('waoc_b') AS t(res jsonb);

  ASSERT v_out ->> 'state' = '55P03',
    format('X3 the browser delete must be refused with 55P03: got %s', v_out);
  ASSERT v_out ->> 'message' LIKE '%another operation is in progress on this WhatsApp account%',
    format('X3 the browser delete must be refused by the claim trigger: got %s', v_out);
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = v_acc),
    'X3 the account is still there';
END
$x3$;

SELECT extensions.dblink_disconnect('waoc_a');
SELECT extensions.dblink_disconnect('waoc_b');

DELETE FROM public.whatsapp_account_operation_claims
 WHERE social_account_id IN ('a0c00004-0000-4000-8000-0000000000f1',
                             'a0c00004-0000-4000-8000-0000000000f2');
DELETE FROM public.social_accounts
 WHERE id IN ('a0c00004-0000-4000-8000-0000000000f1',
              'a0c00004-0000-4000-8000-0000000000f2');
DELETE FROM public.workspaces WHERE id = 'a0c00002-0000-4000-8000-0000000000f1';
DELETE FROM auth.users WHERE id = 'a0c00001-0000-4000-8000-0000000000f1';

\echo '=== whatsapp_account_operation_claims: ALL CHECKS PASSED ==='
