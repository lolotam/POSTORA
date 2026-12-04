-- supabase/tests/instagram_capability_backfill_inventory.sql
--
-- Verifies scripts/ops/instagram-capability-backfill-inventory.sql against
-- real schema tables inside a rolled-back transaction:
--   - direct-login IG accounts keep predicted_outcome = 'reconnect_direct_login'
--     even though page_row_usable is false;
--   - page-linked IG accounts with an unusable or missing Page classify as
--     'reconnect_linked_page_unavailable' whether attaches_shared_grant is true
--     or false;
--   - page-linked IG accounts with a usable Page and shared grant classify as
--     'bootstrap';
--   - standalone read-only invocation of the operator script runs cleanly.

\set ON_ERROR_STOP on

BEGIN;

\set inventory_define_only 1
\ir ../../scripts/ops/instagram-capability-backfill-inventory.sql

INSERT INTO auth.users (id, email)
VALUES ('ac050000-0000-4000-8000-000000000001', 'inventory-test-owner@example.invalid');

-- Facebook Pages:
--   P1 (500001): usable active Page with a protected User grant
--   P2 (500002): unusable Page (needs_reauth = true) with a protected User grant
--   P3 (500003): unusable Page (is_active = false) with no grant
--   P4 (500004): usable active Page without user_token and without protected grant
INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token,
   token_expires_at, is_active, needs_reauth, account_metadata, ig_auth_type)
VALUES
  ('ac050000-0000-4000-8000-000000000010', 'ac050000-0000-4000-8000-000000000001',
   'facebook', '500001', 'inv_page_usable_shared', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{}'::jsonb, NULL),
  ('ac050000-0000-4000-8000-000000000011', 'ac050000-0000-4000-8000-000000000001',
   'facebook', '500002', 'inv_page_unusable_shared', gen_random_uuid()::text,
   now() + interval '30 days', true, true, '{}'::jsonb, NULL),
  ('ac050000-0000-4000-8000-000000000012', 'ac050000-0000-4000-8000-000000000001',
   'facebook', '500003', 'inv_page_inactive', gen_random_uuid()::text,
   now() + interval '30 days', false, false, jsonb_build_object('user_token', gen_random_uuid()::text), NULL),
  ('ac050000-0000-4000-8000-000000000013', 'ac050000-0000-4000-8000-000000000001',
   'facebook', '500004', 'inv_page_token_only', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{}'::jsonb, NULL);

-- Shared protected User grant bound to P1 and P2.
INSERT INTO public.facebook_user_credentials
  (id, user_id, token, provider_user_id, provenance_source, provenance_captured_at, token_expires_at)
VALUES
  ('ac050000-0000-4000-8000-000000000040', 'ac050000-0000-4000-8000-000000000001',
   gen_random_uuid()::text, '600001', 'oauth_exchange', now(), now() + interval '30 days');

INSERT INTO public.facebook_user_credential_bindings
  (social_account_id, user_id, platform, credential_id, verified_facebook_user_id,
   verified_facebook_page_id, evidence_source, connection_version)
VALUES
  ('ac050000-0000-4000-8000-000000000010', 'ac050000-0000-4000-8000-000000000001',
   'facebook', 'ac050000-0000-4000-8000-000000000040', '600001', NULL, 'oauth_exchange', 1),
  ('ac050000-0000-4000-8000-000000000011', 'ac050000-0000-4000-8000-000000000001',
   'facebook', 'ac050000-0000-4000-8000-000000000040', '600001', NULL, 'oauth_exchange', 1);

-- Instagram accounts under test:
--   IG1 (...0021): direct login, no Page -> page_row_usable = false, MUST be reconnect_direct_login
--   IG2 (...0022): page_linked -> P2 (unusable, attaches_shared_grant = true) -> reconnect_linked_page_unavailable
--   IG3 (...0023): page_linked -> P3 (unusable, attaches_shared_grant = false) -> reconnect_linked_page_unavailable
--   IG4 (...0024): page_linked -> P1 (usable, attaches_shared_grant = true) -> bootstrap
--   IG5 (...0025): pre-existing capability row login_kind='page_linked' with page_id IS NULL -> reconnect_linked_page_unavailable
--   IG6 (...0026): page_linked -> P4 (usable, no shared grant, no page user_token) -> reconnect_page_token_only
INSERT INTO public.social_accounts
  (id, user_id, platform, platform_user_id, platform_username, access_token,
   token_expires_at, is_active, needs_reauth, account_metadata, ig_auth_type)
VALUES
  ('ac050000-0000-4000-8000-000000000021', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500021', 'inv_ig_direct', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{}'::jsonb, 'business_login'),
  ('ac050000-0000-4000-8000-000000000022', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500022', 'inv_ig_unusable_shared', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{"facebook_page_id":"500002"}'::jsonb, 'facebook_page'),
  ('ac050000-0000-4000-8000-000000000023', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500023', 'inv_ig_unusable_unshared', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{"facebook_page_id":"500003"}'::jsonb, 'facebook_page'),
  ('ac050000-0000-4000-8000-000000000024', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500024', 'inv_ig_usable_shared', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{"facebook_page_id":"500001"}'::jsonb, 'facebook_page'),
  ('ac050000-0000-4000-8000-000000000025', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500025', 'inv_ig_missing_page_id', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{}'::jsonb, 'facebook_page'),
  ('ac050000-0000-4000-8000-000000000026', 'ac050000-0000-4000-8000-000000000001',
   'instagram', '500026', 'inv_ig_page_token_only', gen_random_uuid()::text,
   now() + interval '30 days', true, false, '{"facebook_page_id":"500004"}'::jsonb, 'facebook_page');

INSERT INTO public.instagram_account_capabilities
  (social_account_id, user_id, login_kind, permission_read_state, credential_generation)
VALUES
  ('ac050000-0000-4000-8000-000000000025', 'ac050000-0000-4000-8000-000000000001',
   'page_linked', 'unknown', 0);

DO $inventory_checks$
DECLARE
  v_row record;
BEGIN
  SELECT login_kind, page_row_usable, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000021';
  ASSERT v_row.login_kind = 'direct'
     AND NOT v_row.page_row_usable
     AND v_row.predicted_outcome = 'reconnect_direct_login',
    format('direct login with page_row_usable=false misclassified as %s', v_row.predicted_outcome);

  SELECT login_kind, attaches_shared_grant, page_row_usable, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000022';
  ASSERT v_row.login_kind = 'page_linked'
     AND v_row.attaches_shared_grant
     AND NOT v_row.page_row_usable
     AND v_row.predicted_outcome = 'reconnect_linked_page_unavailable',
    format('page_linked shared+unusable Page classified as %s', v_row.predicted_outcome);

  SELECT login_kind, attaches_shared_grant, page_row_usable, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000023';
  ASSERT v_row.login_kind = 'page_linked'
     AND NOT v_row.attaches_shared_grant
     AND NOT v_row.page_row_usable
     AND v_row.predicted_outcome = 'reconnect_linked_page_unavailable',
    format('page_linked unshared+unusable Page classified as %s', v_row.predicted_outcome);

  SELECT login_kind, attaches_shared_grant, page_row_usable, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000024';
  ASSERT v_row.login_kind = 'page_linked'
     AND v_row.attaches_shared_grant
     AND v_row.page_row_usable
     AND v_row.predicted_outcome = 'bootstrap',
    format('page_linked shared+usable Page classified as %s', v_row.predicted_outcome);

  SELECT login_kind, page_id_known, page_row_usable, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000025';
  ASSERT v_row.login_kind = 'page_linked'
     AND NOT v_row.page_id_known
     AND NOT v_row.page_row_usable
     AND v_row.predicted_outcome = 'reconnect_linked_page_unavailable',
    format('page_linked missing page_id classified as %s', v_row.predicted_outcome);

  SELECT login_kind, page_row_usable, attaches_shared_grant, page_user_token_present, predicted_outcome
    INTO STRICT v_row
    FROM pg_temp.instagram_capability_backfill_inventory
   WHERE social_account_id = 'ac050000-0000-4000-8000-000000000026';
  ASSERT v_row.login_kind = 'page_linked'
     AND v_row.page_row_usable
     AND NOT v_row.attaches_shared_grant
     AND NOT v_row.page_user_token_present
     AND v_row.predicted_outcome = 'reconnect_page_token_only',
    format('page_linked usable Page without user_token classified as %s', v_row.predicted_outcome);
END;
$inventory_checks$;

ROLLBACK;

-- Verify the standalone read-only operator invocation also runs cleanly.
\unset inventory_define_only
\ir ../../scripts/ops/instagram-capability-backfill-inventory.sql

\echo === instagram_capability_backfill_inventory: ALL CHECKS PASSED ===
