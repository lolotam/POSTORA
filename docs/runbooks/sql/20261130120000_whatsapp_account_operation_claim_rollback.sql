-- Rollback of supabase/migrations/20261130120000_whatsapp_account_operation_claim.sql
--
-- Run it ONLY after the edge code of PR-B is reverted and synced. Otherwise
-- every WhatsApp reconnect and every permanent delete fails with 500, because
-- the edge code would call RPCs that no longer exist.
--
-- The order matters: revert PR-B and wait for the sync FIRST, then run this.
-- Never the SQL first.
--
-- The claim table holds only claims of at most 300 s, so this rollback loses
-- no data. Nothing else in the database is touched: the two live triggers
-- of 20261129120000 are left exactly as they were.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.

BEGIN;

SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_respects_operation_claim
  ON public.social_accounts;

DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_respects_operation_claim();
DROP FUNCTION IF EXISTS public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean);
DROP FUNCTION IF EXISTS public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.release_whatsapp_account_operation_claim(uuid, uuid);
DROP FUNCTION IF EXISTS public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid);

DROP TABLE IF EXISTS public.whatsapp_account_operation_claims;

COMMIT;
