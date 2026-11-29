-- supabase/tests/whatsapp_account_delete_cascades_connectors.sql
-- The permanent WhatsApp account delete removes the account's account-scoped
-- connectors with it. ai_agent_tools.social_account_id is a single-column FK with
-- ON DELETE CASCADE (migration 20260831130000_connector_scope_and_sharing.sql),
-- so deleting the social_accounts row cascades the connector; the composite
-- owner+platform FK on the same pair does not block the delete.
--
-- One transaction, synthetic fixtures, labelled ASSERTs, ROLLBACK, sentinel last.
-- The delete runs under service_role, because that is the role the Edge Function
-- deletes under -- not under the browser role, which is a different path.
-- No secrets and no real accounts. Assumes the migration is applied.
BEGIN;

DO $$
DECLARE
  u_a uuid := 'e1e1e1e1-1111-4111-8111-eeeeeeeeeeee';
  ws_a uuid := 'e1e1e1e1-aaaa-4111-8111-eeeeeeeeeeee';
  acc_a uuid := 'e1e1e1e1-0001-4111-8111-eeeeeeeeeeee';
  tool_a uuid := 'e1e1e1e1-0002-4111-8111-eeeeeeeeeeee';
  tool_all uuid := 'e1e1e1e1-0003-4111-8111-eeeeeeeeeeee';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_a, 'wa-cascade-a-' || u_a::text || '@example.invalid');
  INSERT INTO public.workspaces (id, name, owner_id) VALUES
    (ws_a, 'cascade workspace a', u_a);
  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, access_token, workspace_id, is_active, connection_mode, account_metadata)
  VALUES
    (acc_a, u_a, 'whatsapp', '96500000010', '', ws_a, false, 'cloud_api', '{}');
  -- The account-scoped connector: same user_id and platform as the account.
  INSERT INTO public.ai_agent_tools (id, user_id, name, description, connector_type, social_account_id, platform, scope)
  VALUES (tool_a, u_a, 'woo_store', 'cascade fixture', 'woocommerce', acc_a, 'whatsapp', 'account');
  -- A connector that belongs to no account: it must survive the account delete.
  INSERT INTO public.ai_agent_tools (id, user_id, name, description, connector_type, platform, scope)
  VALUES (tool_all, u_a, 'woo_shared', 'shared fixture', 'woocommerce', 'whatsapp', 'all_accounts');
END $$;

SET LOCAL ROLE service_role;

DO $$
DECLARE
  acc uuid := 'e1e1e1e1-0001-4111-8111-eeeeeeeeeeee';
  tool_a uuid := 'e1e1e1e1-0002-4111-8111-eeeeeeeeeeee';
  tool_all uuid := 'e1e1e1e1-0003-4111-8111-eeeeeeeeeeee';
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = tool_a),
    'C1 the account-scoped connector exists before the delete';

  DELETE FROM public.social_accounts WHERE id = acc;

  ASSERT NOT EXISTS (SELECT 1 FROM public.social_accounts WHERE id = acc),
    'C1 the WhatsApp account is gone after the delete';
  ASSERT NOT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = tool_a),
    'C1 the account-scoped connector was cascaded away with the account';
  ASSERT EXISTS (SELECT 1 FROM public.ai_agent_tools WHERE id = tool_all),
    'C1 a connector that belongs to no account survives the account delete';
END $$;

RESET ROLE;

ROLLBACK;

\echo '=== whatsapp_account_delete_cascades_connectors: ALL CHECKS PASSED ==='
