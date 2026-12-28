-- Social account ownership and WhatsApp write controls (#529).
--
-- Every profile link is bound to the account owner through the existing
-- composite identity on social_profiles. The foreign key keeps its original
-- name and cascade, remains nullable, and is validated in this transaction so
-- an existing mismatch aborts the apply without rewriting any row.
--
-- Direct browser writes to a WhatsApp connection are limited to the owned
-- profile link, health controls and updated_at. Creation and every other
-- change must use the server path. The existing scope guard still fires first
-- and keeps its platform/workspace refusal message.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
-- Rollback (no data is changed by this migration):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_write_guard ON public.social_accounts;
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_write_guard();
--   ALTER TABLE public.social_accounts
--     DROP CONSTRAINT IF EXISTS social_accounts_social_profile_id_fkey;
--   ALTER TABLE public.social_accounts
--     ADD CONSTRAINT social_accounts_social_profile_id_fkey
--     FOREIGN KEY (social_profile_id)
--     REFERENCES public.social_profiles (id)
--     ON DELETE CASCADE;
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.social_accounts
  DROP CONSTRAINT IF EXISTS social_accounts_social_profile_id_fkey;

ALTER TABLE public.social_accounts
  ADD CONSTRAINT social_accounts_social_profile_id_fkey
  FOREIGN KEY (social_profile_id, user_id)
  REFERENCES public.social_profiles (id, user_id)
  ON DELETE CASCADE
  NOT VALID;

ALTER TABLE public.social_accounts
  VALIDATE CONSTRAINT social_accounts_social_profile_id_fkey;

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
DECLARE
  allowed_columns constant text[] := ARRAY[
    'social_profile_id',
    'alerts_snoozed',
    'needs_reauth',
    'failure_count',
    'last_refresh_error',
    'updated_at'
  ];
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.platform = 'whatsapp' THEN
      RAISE EXCEPTION 'social_accounts: clients may not create a WhatsApp connection'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.platform IS DISTINCT FROM 'whatsapp'
     AND NEW.platform IS DISTINCT FROM 'whatsapp' THEN
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - allowed_columns)
     IS DISTINCT FROM (to_jsonb(OLD) - allowed_columns) THEN
    RAISE EXCEPTION 'social_accounts: clients may not change protected fields of a WhatsApp connection'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_write_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_write_guard ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_write_guard
  BEFORE INSERT OR UPDATE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_write_guard();

NOTIFY pgrst, 'reload schema';
COMMIT;
