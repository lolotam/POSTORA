-- supabase/tests/whatsapp_delete_requires_connector_admin.sql
-- WhatsApp deletion and write authorization, and account/profile ownership.
--
-- THE RULE. A signed-in user may delete a WhatsApp social_accounts row only when
-- row.user_id is that user AND that user's role in row.workspace_id is owner or
-- admin. Service-role code, the parent cascade from a deleted workspace, and
-- user deletes, which carry no browser JWT, are not judged by it.
--
-- Two identity modes, because RLS hides what the trigger decides:
--   mode R -- browser shaped. SET LOCAL ROLE authenticated plus JWT claims, so
--             the RLS policies apply and the trigger is reached only for rows
--             the caller may see.
--   mode S -- superuser with claims. RLS is bypassed, so the delete reaches the
--             trigger even when the caller is not the connector. This is the only
--             way to observe the trigger refusing a non-connector.
--
-- One transaction, synthetic fixtures, labelled ASSERTs, expected refusals in
-- nested BEGIN/EXCEPTION blocks, ROLLBACK, sentinel last. Check the source of
-- each refusal: a missing grant also raises 42501, and an unrelated FK also
-- raises 23503. No secrets and no real accounts. Assumes migrations are applied.
BEGIN;

-- ===========================================================================
-- Fixture
-- ===========================================================================
DO $$
DECLARE
  u_a  uuid := 'f4f4f4f4-0001-4111-8111-aaaaaaaaaaaa';
  u_b  uuid := 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb';
  u_c  uuid := 'f4f4f4f4-0003-4111-8111-cccccccccccc';
  u_e  uuid := 'f4f4f4f4-0005-4111-8111-eeeeeeeeeeee';
  u_a2 uuid := 'f4f4f4f4-0006-4111-8111-a22222222222';
  u_m2 uuid := 'f4f4f4f4-0007-4111-8111-b22222222222';

  ws_w  uuid := 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa';
  ws_pb uuid := 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb';
  ws_w2 uuid := 'f4f4f4f4-1003-4111-8111-c22222222222';

  prof_b  uuid := 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb';
  prof_b2 uuid := 'f4f4f4f4-2002-4111-8111-bbbbbbbbbbbb';
  prof_c  uuid := 'f4f4f4f4-2003-4111-8111-cccccccccccc';
  prof_c2 uuid := 'f4f4f4f4-2004-4111-8111-cccccccccccc';

  wa_b_inactive uuid := 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
  wa_b_active   uuid := 'f4f4f4f4-3002-4111-8111-bbbbbbbbbbbb';
  wa_b_profile  uuid := 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb';
  wa_b_promote  uuid := 'f4f4f4f4-3004-4111-8111-bbbbbbbbbbbb';
  wa_b_removed  uuid := 'f4f4f4f4-3005-4111-8111-bbbbbbbbbbbb';
  wa_b_s        uuid := 'f4f4f4f4-3006-4111-8111-bbbbbbbbbbbb';
  wa_b_conn     uuid := 'f4f4f4f4-3007-4111-8111-bbbbbbbbbbbb';
  wa_b_scope    uuid := 'f4f4f4f4-3008-4111-8111-bbbbbbbbbbbb';
  wa_b_not_conn uuid := 'f4f4f4f4-3009-4111-8111-bbbbbbbbbbbb';
  wa_anon       uuid := 'f4f4f4f4-3020-4111-8111-bbbbbbbbbbbb';
  wa_anon_s     uuid := 'f4f4f4f4-3012-4111-8111-bbbbbbbbbbbb';
  fb_b          uuid := 'f4f4f4f4-3010-4111-8111-bbbbbbbbbbbb';
  fb_b_platform uuid := 'f4f4f4f4-3013-4111-8111-bbbbbbbbbbbb';
  fb_b_other_ws uuid := 'f4f4f4f4-3014-4111-8111-bbbbbbbbbbbb';
  wa_b_on_c     uuid := 'f4f4f4f4-3011-4111-8111-bbbbbbbbbbbb';
  wa_c          uuid := 'f4f4f4f4-3101-4111-8111-cccccccccccc';
  wa_c_profile  uuid := 'f4f4f4f4-3102-4111-8111-cccccccccccc';
  wa_c_s1       uuid := 'f4f4f4f4-3103-4111-8111-cccccccccccc';
  wa_c_s3       uuid := 'f4f4f4f4-3104-4111-8111-cccccccccccc';
  wa_c_conn     uuid := 'f4f4f4f4-3105-4111-8111-cccccccccccc';
  wa_c_batch    uuid := 'f4f4f4f4-3106-4111-8111-cccccccccccc';
  wa_a          uuid := 'f4f4f4f4-3201-4111-8111-aaaaaaaaaaaa';
  wa_e          uuid := 'f4f4f4f4-3301-4111-8111-eeeeeeeeeeee';
  wa_m2         uuid := 'f4f4f4f4-3401-4111-8111-b22222222222';

  tool_b uuid := 'f4f4f4f4-4001-4111-8111-bbbbbbbbbbbb';
  tool_c uuid := 'f4f4f4f4-4101-4111-8111-cccccccccccc';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_a,  'wa-delete-a-'  || u_a::text  || '@example.invalid'),
    (u_b,  'wa-delete-b-'  || u_b::text  || '@example.invalid'),
    (u_c,  'wa-delete-c-'  || u_c::text  || '@example.invalid'),
    (u_e,  'wa-delete-e-'  || u_e::text  || '@example.invalid'),
    (u_a2, 'wa-delete-a2-' || u_a2::text || '@example.invalid'),
    (u_m2, 'wa-delete-m2-' || u_m2::text || '@example.invalid');

  INSERT INTO public.workspaces (id, name, owner_id, is_personal) VALUES
    (ws_w,  'whatsapp delete workspace',        u_a,  false),
    (ws_pb, 'whatsapp delete personal space',   u_b,  true),
    (ws_w2, 'whatsapp delete workspace two',    u_a2, false);

  -- W: A owns it, C administers it, B and E are agents. PB: B owns it.
  INSERT INTO public.workspace_members (workspace_id, user_id, role) VALUES
    (ws_w,  u_a,  'owner'),
    (ws_w,  u_c,  'admin'),
    (ws_w,  u_b,  'agent'),
    (ws_w,  u_e,  'agent'),
    (ws_pb, u_b,  'owner'),
    (ws_w2, u_a2, 'owner'),
    (ws_w2, u_m2, 'agent');

  INSERT INTO public.social_profiles (id, user_id, name) VALUES
    (prof_b,  u_b, 'delete fixture one'),
    (prof_b2, u_b, 'delete fixture two'),
    (prof_c,  u_c, 'delete fixture three'),
    (prof_c2, u_c, 'delete fixture four');

  -- Every case owns its own row, so no case consumes another case's data.
  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, access_token, workspace_id, social_profile_id, is_active, connection_mode, account_metadata)
  VALUES
    (wa_b_inactive, u_b, 'whatsapp', '96500000301', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_b_active,   u_b, 'whatsapp', '96500000302', '', ws_w, NULL,         true,  'cloud_api', '{}'),
    (wa_b_profile,  u_b, 'whatsapp', '96500000303', '', ws_w, prof_b,      true,  'cloud_api', '{}'),
    (wa_b_promote,  u_b, 'whatsapp', '96500000304', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_b_removed,  u_b, 'whatsapp', '96500000305', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_b_s,        u_b, 'whatsapp', '96500000306', '', ws_w, prof_b2,     false, 'cloud_api', '{}'),
    (wa_b_conn,     u_b, 'whatsapp', '96500000307', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_b_scope,    u_b, 'whatsapp', '96500000308', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_b_not_conn, u_b, 'whatsapp', '96500000309', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_anon,       u_b, 'whatsapp', '96500000320', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_anon_s,     u_b, 'whatsapp', '96500000340', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (fb_b,          u_b, 'facebook', '96500000310', '', NULL, NULL,         true,  'cloud_api', '{}'),
    (fb_b_platform, u_b, 'facebook', '96500000341', '', ws_w, NULL,         true,  'cloud_api', '{}'),
    (fb_b_other_ws, u_b, 'facebook', '96500000342', '', NULL, NULL,         true,  'cloud_api', '{}'),
    (wa_b_on_c,     u_b, 'whatsapp', '96500000343', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_c,          u_c, 'whatsapp', '96500000311', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_c_profile,  u_c, 'whatsapp', '96500000312', '', ws_w, prof_c,      false, 'cloud_api', '{}'),
    (wa_c_s1,       u_c, 'whatsapp', '96500000313', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_c_s3,       u_c, 'whatsapp', '96500000314', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_c_conn,     u_c, 'whatsapp', '96500000315', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_c_batch,    u_c, 'whatsapp', '96500000321', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_a,          u_a, 'whatsapp', '96500000316', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_e,          u_e, 'whatsapp', '96500000317', '', ws_w, NULL,         false, 'cloud_api', '{}'),
    (wa_m2,         u_m2,'whatsapp', '96500000318', '', ws_w2, NULL,        false, 'cloud_api', '{}');

  -- Account-scoped connectors. ai_agent_tools.social_account_id is a
  -- single-column FK with ON DELETE CASCADE, so a connector never blocks the
  -- delete of its account.
  INSERT INTO public.ai_agent_tools
    (id, user_id, name, description, connector_type, social_account_id, platform, scope)
  VALUES
    (tool_b, u_b, 'woo_store_b', 'refused delete fixture', 'woocommerce', wa_b_conn, 'whatsapp', 'account'),
    (tool_c, u_c, 'woo_store_c', 'allowed delete fixture', 'woocommerce', wa_c_conn, 'whatsapp', 'account');
END $$;

-- ===========================================================================
-- Mode R: B is the connector and only an agent in W.
-- ===========================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
  fk text;
BEGIN
  -- P1: the profile owner differs from the account owner, even in one workspace.
  BEGIN
    UPDATE public.social_accounts
       SET social_profile_id = 'f4f4f4f4-2004-4111-8111-cccccccccccc'
     WHERE id = 'f4f4f4f4-3011-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'P1 failed: a cross-owner profile link was not refused' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS fk = CONSTRAINT_NAME;
    ASSERT SQLSTATE = '23503' AND fk = 'social_accounts_social_profile_id_fkey',
      'P1 refused by the account/profile foreign key';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts
                  WHERE id = 'f4f4f4f4-3011-4111-8111-bbbbbbbbbbbb' AND social_profile_id IS NULL),
    'P1 the original profile link remains';

  -- R1: the connector without the admin role is refused, and the row stays.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'R1 failed: an agent deleted their own WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'R1 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'R1 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb'),
    'R1 the account is still there';

  -- R2: an active row is refused on the same terms as an inactive one.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3002-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'R2 failed: an agent deleted their own active WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'R2 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'R2 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3002-4111-8111-bbbbbbbbbbbb'),
    'R2 the account is still there';

  -- R3: a non-WhatsApp row is untouched by the rule.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3010-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R3 a facebook row is deleted';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3010-4111-8111-bbbbbbbbbbbb'),
    'R3 the facebook row is gone';

  -- R4: the cascade from the caller's own social profile is refused too.
  BEGIN
    DELETE FROM public.social_profiles WHERE id = 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'R4 failed: the profile cascade deleted a WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'R4 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'R4 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_profiles WHERE id = 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb'),
    'R4 the profile is still there';
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb'),
    'R4 the account is still there';

  -- R11: a refused delete leaves the account-scoped connector in place. The
  -- whole statement aborts, so nothing the statement did survives it.
  ASSERT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = 'f4f4f4f4-4001-4111-8111-bbbbbbbbbbbb'),
    'R11 the connector exists before the delete';
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3007-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'R11 failed: an agent deleted a WhatsApp account with a connector' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'R11 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'R11 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3007-4111-8111-bbbbbbbbbbbb'),
    'R11 the account is still there';
  ASSERT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = 'f4f4f4f4-4001-4111-8111-bbbbbbbbbbbb'),
    'R11 the connector survived the refused delete';
END $$;

-- ===========================================================================
-- The anonymous caller: no signed-in user, so nothing is visible to delete.
-- ===========================================================================
RESET ROLE;
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- A1: the anonymous caller deletes nothing.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3020-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 0, 'A1 the anonymous caller deleted nothing';

  -- A3: the write guard must refuse the insert before RLS would reject it.
  BEGIN
    INSERT INTO public.social_accounts
      (user_id, platform, platform_user_id, access_token, workspace_id, connection_mode)
    VALUES ('f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'whatsapp', '96500000350', '',
            'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa', 'cloud_api');
    RAISE EXCEPTION 'A3 failed: anon inserted a WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501' AND SQLERRM NOT LIKE 'permission denied for %'
      AND SQLERRM NOT LIKE '%row-level security policy%', 'A3 refused before grants or RLS could mask the guard';
  END;

  UPDATE public.social_accounts SET is_active = true WHERE id = 'f4f4f4f4-3020-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 0, 'A4 RLS prevents anon from reaching the row';
END $$;

RESET ROLE;

-- The row belongs to a signed-in user, so RLS hides it from anon: the check
-- that it is still there runs as superuser.
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3020-4111-8111-bbbbbbbbbbbb'),
    'A1 the account is still there';
  ASSERT (SELECT is_active FROM public.social_accounts WHERE id = 'f4f4f4f4-3020-4111-8111-bbbbbbbbbbbb') IS FALSE,
    'A4 the account remains inactive';
END $$;

-- ===========================================================================
-- Mode S: superuser with the claims of an anonymous caller. RLS is bypassed,
-- so the delete reaches the trigger even though an anonymous caller may not
-- see the row. The rule is judged for 'anon' as well as for 'authenticated',
-- and an anonymous caller carries no user id, so the delete is refused.
-- ===========================================================================
SELECT set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);

DO $$
BEGIN
  -- A2: the anonymous caller is refused by the rule.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3012-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'A2 failed: an anonymous caller deleted a WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'A2 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'A2 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3012-4111-8111-bbbbbbbbbbbb'),
    'A2 the account is still there';
END $$;

-- ===========================================================================
-- Mode R: C is the connector and an admin in W.
-- ===========================================================================
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0003-4111-8111-cccccccccccc', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
  assignment text;
  before_write jsonb;
  target_id constant uuid := 'f4f4f4f4-3106-4111-8111-cccccccccccc';
BEGIN
  -- W1: even the workspace admin must use the server path to create a connection.
  BEGIN
    INSERT INTO public.social_accounts
      (user_id, platform, platform_user_id, access_token, workspace_id, connection_mode)
    VALUES ('f4f4f4f4-0003-4111-8111-cccccccccccc', 'whatsapp', '96500000351', '',
            'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa', 'cloud_api');
    RAISE EXCEPTION 'W1 failed: an admin inserted a WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501' AND SQLERRM NOT LIKE 'permission denied for %'
      AND SQLERRM NOT LIKE '%row-level security policy%', 'W1 refused by the write guard';
  END;

  -- W2: test each protected write separately so one forbidden field cannot mask another.
  SELECT to_jsonb(a) INTO STRICT before_write FROM public.social_accounts a WHERE a.id = target_id;
  FOR assignment IN VALUES
    ('platform_username = ''fixture-number-name'''),
    ('access_token = ''fixture-access'''),
    ('refresh_token = ''fixture-refresh'''),
    ('token_expires_at = ''2030-01-01T00:00:00Z'''),
    ('account_metadata = ''{"fixture": true}'''),
    ('is_active = true')
  LOOP
    BEGIN
      EXECUTE 'UPDATE public.social_accounts SET ' || assignment || ' WHERE id = $1' USING target_id;
      RAISE EXCEPTION 'W2 failed: admin update was not refused: %', assignment USING ERRCODE = 'assert_failure';
    EXCEPTION WHEN insufficient_privilege THEN
      ASSERT SQLSTATE = '42501' AND SQLERRM NOT LIKE 'permission denied for %'
        AND SQLERRM NOT LIKE '%row-level security policy%', 'W2 refused by the write guard: ' || assignment;
    END;
    ASSERT (SELECT to_jsonb(a) FROM public.social_accounts a WHERE a.id = target_id) = before_write,
      'W2 rejected update preserved the account: ' || assignment;
  END LOOP;

  -- R5: the connector with the admin role may delete.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3101-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R5 the admin connector deleted the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3101-4111-8111-cccccccccccc'),
    'R5 the account is gone';

  -- R7: the profile cascade of an admin connector succeeds.
  DELETE FROM public.social_profiles WHERE id = 'f4f4f4f4-2003-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R7 the profile was deleted';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_profiles WHERE id = 'f4f4f4f4-2003-4111-8111-cccccccccccc'),
    'R7 the profile is gone';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3102-4111-8111-cccccccccccc'),
    'R7 the account went with the profile';

  -- R12: a connector does not block the delete. The account-scoped connector
  -- goes with the account instead of turning the delete into a refusal.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3105-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R12 the account with a connector was deleted';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3105-4111-8111-cccccccccccc'),
    'R12 the account is gone';
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = 'f4f4f4f4-4101-4111-8111-cccccccccccc'),
    'R12 the connector went with the account';
END $$;

-- ===========================================================================
-- Mode R: C can delete the profile after P1 rejected the other member's link.
-- ===========================================================================
DO $$
DECLARE
  v_rows integer;
BEGIN
  DELETE FROM public.social_profiles WHERE id = 'f4f4f4f4-2004-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'P1 the profile owner can delete the profile';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_profiles WHERE id = 'f4f4f4f4-2004-4111-8111-cccccccccccc'),
    'P1 the profile is gone';
END $$;

RESET ROLE;

-- The account belongs to another member, so RLS hides it from C: the check
-- that it is still there runs as superuser. Under RLS the SELECT would see
-- no row and the assertion would fail whatever the cascade did.
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3011-4111-8111-bbbbbbbbbbbb'),
    'P1 the other member''s account is still there';
END $$;

-- ===========================================================================
-- Mode R: A is the connector and the owner of W.
-- ===========================================================================
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0001-4111-8111-aaaaaaaaaaaa', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- R6: the owner may delete their own number.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3201-4111-8111-aaaaaaaaaaaa';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R6 the owner connector deleted the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3201-4111-8111-aaaaaaaaaaaa'),
    'R6 the account is gone';

  -- R8: the owner is not the connector of this row, so RLS hides it and the
  -- delete matches nothing. The trigger is never reached.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 0, 'R8 the owner deleted nothing';
END $$;

RESET ROLE;

-- The row is another user's, so RLS hides it from A: the check that it is
-- still there runs as superuser.
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb'),
    'R8 the account is still there';
END $$;

-- ===========================================================================
-- Mode R: B is promoted to admin in W, as superuser.
-- ===========================================================================
RESET ROLE;
UPDATE public.workspace_members SET role = 'admin'
 WHERE workspace_id = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'
   AND user_id = 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- R10: the same connector, now an admin, may delete.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3004-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'R10 the promoted connector deleted the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3004-4111-8111-bbbbbbbbbbbb'),
    'R10 the account is gone';
END $$;

RESET ROLE;
UPDATE public.workspace_members SET role = 'agent'
 WHERE workspace_id = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'
   AND user_id = 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb';

-- ===========================================================================
-- Mode R: B is the connector and only an agent in W. The scope guard.
-- ===========================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- U1: laundering by workspace_id is refused.
  BEGIN
    UPDATE public.social_accounts
       SET workspace_id = 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb'
     WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'U1 failed: the workspace of a WhatsApp account was moved' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'U1 refused with 42501';
    ASSERT SQLERRM LIKE '%may not change the platform or workspace%', 'U1 refused by the scope guard';
  END;
  ASSERT (SELECT workspace_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb')
         = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'::uuid,
    'U1 the workspace is unchanged';

  -- U2: laundering by platform is refused.
  BEGIN
    UPDATE public.social_accounts
       SET platform = 'facebook'
     WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'U2 failed: the platform of a WhatsApp account was changed' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'U2 refused with 42501';
    ASSERT SQLERRM LIKE '%may not change the platform or workspace%', 'U2 refused by the scope guard';
  END;
  ASSERT (SELECT platform FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb') = 'whatsapp',
    'U2 the platform is unchanged';

  -- U3: the guard is not a scope lock. Moving a number out of its profile is
  -- still the connector's business.
  UPDATE public.social_accounts
     SET social_profile_id = NULL
   WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'U3 the profile link was cleared';
  ASSERT (SELECT social_profile_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb') IS NULL,
    'U3 the account is out of its profile';

  -- U4: the connector cannot change the WhatsApp number by updating its identity.
  BEGIN
    UPDATE public.social_accounts
       SET platform_user_id = '96500009999'
     WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'U4 failed: the WhatsApp identity was changed' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501' AND SQLERRM NOT LIKE 'permission denied for %'
      AND SQLERRM NOT LIKE '%row-level security policy%', 'U4 refused by the write guard';
  END;
  ASSERT (SELECT platform_user_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3001-4111-8111-bbbbbbbbbbbb') = '96500000301',
    'U4 the platform_user_id is unchanged';

  -- U8: the connector can relink an owned profile and update all health controls.
  UPDATE public.social_accounts
     SET social_profile_id = 'f4f4f4f4-2002-4111-8111-bbbbbbbbbbbb', alerts_snoozed = true,
         needs_reauth = true, failure_count = 2, last_refresh_error = 'fixture health error'
   WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1 AND EXISTS (
    SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb'
      AND social_profile_id = 'f4f4f4f4-2002-4111-8111-bbbbbbbbbbbb'
      AND alerts_snoozed AND needs_reauth AND failure_count = 2 AND last_refresh_error = 'fixture health error'
  ), 'U8 the owned link and health controls were persisted';

  UPDATE public.social_accounts
     SET social_profile_id = 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb'
   WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1 AND (SELECT social_profile_id FROM public.social_accounts
    WHERE id = 'f4f4f4f4-3003-4111-8111-bbbbbbbbbbbb') = 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb'::uuid,
    'U8 the connector moved the account from one owned profile to another';

  -- U6: laundering into WhatsApp is refused. The guard reads the new platform
  -- as well as the old one, so a facebook row cannot be turned into a
  -- WhatsApp one either.
  BEGIN
    UPDATE public.social_accounts
       SET platform = 'whatsapp'
     WHERE id = 'f4f4f4f4-3013-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'U6 failed: the platform of a facebook account was changed to whatsapp' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'U6 refused with 42501';
    ASSERT SQLERRM LIKE '%may not change the platform or workspace%', 'U6 refused by the scope guard';
  END;
  ASSERT (SELECT platform FROM public.social_accounts WHERE id = 'f4f4f4f4-3013-4111-8111-bbbbbbbbbbbb') = 'facebook',
    'U6 the platform is unchanged';

  -- U7: the guard is about WhatsApp rows only. A facebook row may move
  -- between workspaces: the rule does not key on it, so the guard leaves it
  -- alone.
  UPDATE public.social_accounts
     SET workspace_id = 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb'
   WHERE id = 'f4f4f4f4-3014-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'U7 the facebook account moved';
  ASSERT (SELECT workspace_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3014-4111-8111-bbbbbbbbbbbb')
         = 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb'::uuid,
    'U7 the facebook account is in the workspace the caller chose';

  UPDATE public.social_accounts SET is_active = false WHERE id = 'f4f4f4f4-3014-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1 AND (SELECT is_active FROM public.social_accounts
    WHERE id = 'f4f4f4f4-3014-4111-8111-bbbbbbbbbbbb') IS FALSE, 'U9 other-platform disconnect still works';
END $$;

-- ===========================================================================
-- The service role is trusted: it moves a WhatsApp row's workspace.
-- ===========================================================================
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'service_role')::text, true);

DO $$
DECLARE
  v_rows integer;
  fk text;
  b constant uuid := 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb';
  c constant uuid := 'f4f4f4f4-0003-4111-8111-cccccccccccc';
  profile_b constant uuid := 'f4f4f4f4-2001-4111-8111-bbbbbbbbbbbb';
  workspace_w constant uuid := 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa';
  new_account uuid;
BEGIN
  -- P2: the service role cannot insert a non-WhatsApp account on a foreign profile.
  BEGIN
    INSERT INTO public.social_accounts
      (user_id, platform, platform_user_id, access_token, social_profile_id)
    VALUES (c, 'facebook', '96500000352', '', profile_b);
    RAISE EXCEPTION 'P2 failed: the trusted cross-owner insert was not refused' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS fk = CONSTRAINT_NAME;
    ASSERT SQLSTATE = '23503' AND fk = 'social_accounts_social_profile_id_fkey',
      'P2 refused by the account/profile foreign key';
  END;

  -- A valid owned link remains insertable by the service role.
  INSERT INTO public.social_accounts
    (user_id, platform, platform_user_id, access_token, social_profile_id)
  VALUES (b, 'facebook', '96500000352', '', profile_b)
  RETURNING id INTO STRICT new_account;
  ASSERT (SELECT social_profile_id FROM public.social_accounts WHERE id = new_account) = profile_b,
    'P2 the trusted owned insert retained the profile link';

  -- P3: a trusted attempt to change the account owner must also preserve the FK.
  BEGIN
    UPDATE public.social_accounts SET user_id = c WHERE id = new_account;
    RAISE EXCEPTION 'P3 failed: the trusted cross-owner update was not refused' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS fk = CONSTRAINT_NAME;
    ASSERT SQLSTATE = '23503' AND fk = 'social_accounts_social_profile_id_fkey',
      'P3 refused by the account/profile foreign key';
  END;
  ASSERT (SELECT user_id FROM public.social_accounts WHERE id = new_account) = b,
    'P3 the account owner is unchanged';

  -- W3: service code can still create an owned connection and update protected fields.
  INSERT INTO public.social_accounts
    (user_id, platform, platform_user_id, access_token, workspace_id, social_profile_id, is_active, connection_mode)
  VALUES (b, 'whatsapp', '96500000353', 'fixture-initial', workspace_w, profile_b, false, 'cloud_api')
  RETURNING id INTO STRICT new_account;

  UPDATE public.social_accounts
     SET access_token = 'fixture-reconnected', is_active = true, account_metadata = '{"fixture": true}'
   WHERE id = new_account;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1 AND EXISTS (
    SELECT 1 FROM public.social_accounts WHERE id = new_account AND social_profile_id = profile_b
      AND access_token = 'fixture-reconnected' AND is_active AND account_metadata = '{"fixture": true}'::jsonb
  ), 'W3 the trusted WhatsApp update was persisted';

  -- U5: the service role writes workspace_id on reconnect, so the guard lets it
  -- through and puts it back afterwards.
  UPDATE public.social_accounts
     SET workspace_id = 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb'
   WHERE id = 'f4f4f4f4-3008-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'U5 the service role moved the account';
  ASSERT (SELECT workspace_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3008-4111-8111-bbbbbbbbbbbb')
         = 'f4f4f4f4-1002-4111-8111-bbbbbbbbbbbb'::uuid,
    'U5 the account is in the workspace the service role chose';

  UPDATE public.social_accounts
     SET workspace_id = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'
   WHERE id = 'f4f4f4f4-3008-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'U5 the service role moved the account back';
  ASSERT (SELECT workspace_id FROM public.social_accounts WHERE id = 'f4f4f4f4-3008-4111-8111-bbbbbbbbbbbb')
         = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'::uuid,
    'U5 the account is back in its workspace';
END $$;

RESET ROLE;

-- ===========================================================================
-- Mode S: superuser with the claims of A, the owner of W and not the
-- connector of the rows below. The rule needs both halves: the connector AND
-- the role. A workspace owner who did not connect the number is refused.
-- ===========================================================================
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0001-4111-8111-aaaaaaaaaaaa', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  -- S1: the owner of the workspace, not the connector, is refused.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc';
    RAISE EXCEPTION 'S1 failed: a workspace owner deleted a member''s WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'S1 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'S1 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc'),
    'S1 the account is still there';

  -- S1b: the same, for a row owned by an agent rather than by an admin.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3009-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'S1b failed: a workspace owner deleted another member''s WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'S1b refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'S1b refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3009-4111-8111-bbbbbbbbbbbb'),
    'S1b the account is still there';
END $$;

-- ===========================================================================
-- Mode S: superuser with the claims of B, an agent who is not the connector
-- of this row.
-- ===========================================================================
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  -- S2: a member who is neither the connector nor an admin is refused.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc';
    RAISE EXCEPTION 'S2 failed: an agent deleted another member''s WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'S2 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'S2 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc'),
    'S2 the account is still there';
END $$;

-- ===========================================================================
-- Mode S: superuser with the claims of C, the admin connector.
-- ===========================================================================
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0003-4111-8111-cccccccccccc', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- S3: the admin connector may delete.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3104-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'S3 the admin connector deleted the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3104-4111-8111-cccccccccccc'),
    'S3 the account is gone';
END $$;

-- ===========================================================================
-- Mode S: the same admin connector, with one of their own rows and one row
-- of another member in a single statement. The statement aborts, so the row
-- the caller was allowed to delete stays too: a refused delete never leaves a
-- half-finished statement behind.
-- ===========================================================================
DO $$
BEGIN
  -- S7: a mixed batch is refused as a whole.
  BEGIN
    DELETE FROM public.social_accounts
     WHERE id IN ('f4f4f4f4-3106-4111-8111-cccccccccccc',
                  'f4f4f4f4-3009-4111-8111-bbbbbbbbbbbb');
    RAISE EXCEPTION 'S7 failed: a mixed batch was accepted' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'S7 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'S7 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3106-4111-8111-cccccccccccc'),
    'S7 the caller''s own row survived the refused batch';
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3009-4111-8111-bbbbbbbbbbbb'),
    'S7 the other member''s row survived the refused batch';
END $$;

-- ===========================================================================
-- Mode S: superuser with the claims of B, the connector and only an agent.
-- The profile cascade is refused here too.
-- ===========================================================================
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  -- S4: the profile cascade reaches the trigger and is refused.
  BEGIN
    DELETE FROM public.social_profiles WHERE id = 'f4f4f4f4-2002-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'S4 failed: the profile cascade deleted a WhatsApp account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'S4 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'S4 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_profiles WHERE id = 'f4f4f4f4-2002-4111-8111-bbbbbbbbbbbb'),
    'S4 the profile is still there';
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3006-4111-8111-bbbbbbbbbbbb'),
    'S4 the account is still there';
END $$;

-- ===========================================================================
-- The service role may delete: it is not judged by the rule.
-- ===========================================================================
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'service_role')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- S5: the service role deletes the account.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3002-4111-8111-bbbbbbbbbbbb';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'S5 the service role deleted the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3002-4111-8111-bbbbbbbbbbbb'),
    'S5 the account is gone';
END $$;

RESET ROLE;

-- ===========================================================================
-- No claims: no browser JWT, so no one is judged. This is the shape of the
-- Auth service deleting a user and of a psql session.
-- ===========================================================================
SELECT set_config('request.jwt.claims', '', true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- S6: without a browser JWT the delete is not judged.
  DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'S6 the unjudged delete removed the account';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3103-4111-8111-cccccccccccc'),
    'S6 the account is gone';
END $$;

-- ===========================================================================
-- Mode R: A2 owns W2 and M2 connected a number in it. Deleting the workspace
-- is the workspace's own business, and the cascade must not be blocked.
-- ===========================================================================
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0006-4111-8111-a22222222222', 'role', 'authenticated')::text, true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- C1: the workspace owner deletes the workspace.
  DELETE FROM public.workspaces WHERE id = 'f4f4f4f4-1003-4111-8111-c22222222222';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'C1 the workspace was deleted';
END $$;

RESET ROLE;

-- The account belongs to another member, so RLS hides it from A2: the check
-- that it is gone runs as superuser. Under RLS the SELECT would see no row
-- and the NOT EXISTS would hold whatever the cascade did.
DO $$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3401-4111-8111-b22222222222'),
    'C1 the account went with the workspace';
END $$;

-- ===========================================================================
-- No claims: the Auth service deletes the user, and the cascade must not be
-- blocked.
-- ===========================================================================
SELECT set_config('request.jwt.claims', '', true);

DO $$
DECLARE
  v_rows integer;
BEGIN
  -- C2: the user is deleted and the account goes with them.
  DELETE FROM auth.users WHERE id = 'f4f4f4f4-0005-4111-8111-eeeeeeeeeeee';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'C2 the user was deleted';
  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3301-4111-8111-eeeeeeeeeeee'),
    'C2 the account went with the user';
END $$;

-- ===========================================================================
-- Mode R: B, whose membership in W is removed first. The workspace still
-- exists, so the workspace test must not fail open: a caller who is not a
-- member any more is refused, not waved through. This runs last, because it
-- takes B out of W.
-- ===========================================================================
DELETE FROM public.workspace_members
 WHERE workspace_id = 'f4f4f4f4-1001-4111-8111-aaaaaaaaaaaa'
   AND user_id = 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  json_build_object('sub', 'f4f4f4f4-0002-4111-8111-bbbbbbbbbbbb', 'role', 'authenticated')::text, true);

DO $$
BEGIN
  -- R9: the connector without a membership is refused.
  BEGIN
    DELETE FROM public.social_accounts WHERE id = 'f4f4f4f4-3005-4111-8111-bbbbbbbbbbbb';
    RAISE EXCEPTION 'R9 failed: a caller without a membership deleted the account' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLSTATE = '42501', 'R9 refused with 42501';
    ASSERT SQLERRM LIKE '%only by the user who connected it%', 'R9 refused by the delete trigger';
  END;
  ASSERT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = 'f4f4f4f4-3005-4111-8111-bbbbbbbbbbbb'),
    'R9 the account is still there';
END $$;

RESET ROLE;

-- ===========================================================================
-- The catalogue: both triggers exist, both functions have the intended
-- security, and the delete trigger's owner can read public.workspaces without
-- RLS. Without that last one the workspace test would see no row and let every
-- delete through.
-- ===========================================================================
DO $$
DECLARE
  v_triggers integer;
  v_owner_reads_workspaces boolean;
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
  ASSERT v_triggers = 2, 'K1 both triggers are present and enabled';

  ASSERT (SELECT prosecdef FROM pg_proc
           WHERE oid = 'public.social_accounts_whatsapp_delete_requires_connector_admin()'::regprocedure),
    'K1 the delete trigger runs as its owner';
  ASSERT NOT (SELECT prosecdef FROM pg_proc
                WHERE oid = 'public.social_accounts_whatsapp_scope_client_guard()'::regprocedure),
    'K1 the scope guard runs as the caller';

  ASSERT NOT has_function_privilege('authenticated',
           'public.social_accounts_whatsapp_delete_requires_connector_admin()', 'EXECUTE'),
    'K1 authenticated cannot execute the delete trigger function';
  ASSERT NOT has_function_privilege('service_role',
           'public.social_accounts_whatsapp_scope_client_guard()', 'EXECUTE'),
    'K1 service_role cannot execute the scope guard function';

  -- The migration's own precondition, with the migration's own query: the
  -- apply refuses to install the trigger unless this holds, so a false here
  -- means the apply would have aborted. The harness runs as a superuser, so
  -- it holds here. One query, two claims: the fact the rule rests on, and
  -- the fact the apply checks.
  SELECT EXISTS (
    SELECT 1
      FROM pg_proc function
      JOIN pg_roles owner_role ON owner_role.rolname = pg_get_userbyid(function.proowner)
      JOIN pg_class workspaces
        ON workspaces.relname = 'workspaces'
       AND workspaces.relnamespace = 'public'::regnamespace
     WHERE function.oid = 'public.social_accounts_whatsapp_delete_requires_connector_admin()'::regprocedure
       AND (owner_role.rolsuper
            OR owner_role.rolbypassrls
            OR (workspaces.relowner = owner_role.oid AND NOT workspaces.relforcerowsecurity)))
    INTO v_owner_reads_workspaces;

  ASSERT v_owner_reads_workspaces,
    'K1 the delete trigger owner reads public.workspaces without RLS';
  ASSERT v_owner_reads_workspaces,
    'K1 the migration precondition holds: the apply would not have aborted';
END $$;

ROLLBACK;

\echo '=== whatsapp_delete_requires_connector_admin: ALL CHECKS PASSED ==='
