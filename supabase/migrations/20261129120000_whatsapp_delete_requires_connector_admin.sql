-- Deleting a WhatsApp number: only the user who connected it, and only while that
-- user holds workspace role owner or admin in the number's workspace (#527 item 1).
--
-- THE RULE. A signed-in user may delete a WhatsApp social_accounts row only when
-- row.user_id is that user AND that user's role in row.workspace_id is owner or
-- admin. Service-role code, the parent cascade from a deleted workspace, and
-- user deletes, which carry no browser JWT, are not judged by it.
-- whatsapp-oauth (action delete_disconnected) applies the same rule and is the
-- product path; this file is the boundary.
--
-- WHY TRIGGERS. "Users can delete own social accounts" lets the connector delete
-- the row whatever their role has become, and so does a cascade from their own
-- social_profiles row. A policy does not see a cascade, and a delete refused by
-- RLS is a silent zero-row result. The connector could also move the row to a
-- workspace they own, or change its platform, before deleting it.
--
-- CONNECTORS NEVER BLOCK A DELETE. ai_agent_tools.social_account_id is a
-- single-column FK with ON DELETE CASCADE, so an account-scoped connector goes
-- with the account instead of turning the delete into a foreign-key refusal.
-- A refused delete aborts the whole statement, so the connector stays put.
--
-- WHAT THE UPDATE GUARD IS NOT. It stops a client changing platform or
-- workspace_id on a WhatsApp row, which is what the delete rule keys on. It is
-- NOT a scope lock: is_active, tokens, platform_user_id and metadata remain
-- writable by the connector through "Users can update own social accounts".
-- user_id needs no guard: that policy has no WITH CHECK, so its USING expression
-- is applied to the new row and a client cannot hand the row to another user.
--
-- APPLY LAST. Apply only after the frontend that routes WhatsApp deletes through
-- whatsapp-oauth is live. The earlier frontend deletes the account's connectors
-- before the row, so a refusal here would leave them deleted and unrecoverable.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
-- Rollback (no data is changed by this migration):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_connector_admin ON public.social_accounts;
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_scope_client_guard ON public.social_accounts;
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_requires_connector_admin();
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_scope_client_guard();
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.platform IS DISTINCT FROM 'whatsapp' THEN
    RETURN OLD;
  END IF;

  -- The JWT role, not current_user: a cascade from social_profiles runs as the
  -- owner of social_accounts, so current_user cannot show the browser that
  -- started it. Service-role requests, cron, the Auth service and psql carry no
  -- browser JWT and are not judged here. A user delete is not an exemption of
  -- its own: it carries no browser JWT, so the rule is not applied to it.
  IF coalesce(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;

  -- The workspace itself is being deleted, which its owner may do from the
  -- browser. That delete has its own authorisation and must not be blocked.
  -- This function must be owned by a role that reads public.workspaces without
  -- RLS; otherwise this test would see no row and let every delete through.
  IF OLD.workspace_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.workspaces w WHERE w.id = OLD.workspace_id) THEN
    RETURN OLD;
  END IF;

  -- The rule: the user who connected the number, holding owner or admin in the
  -- row's workspace. A missing membership, a NULL workspace and a NULL
  -- auth.uid() all fail this test, so the trigger refuses them.
  IF OLD.user_id = auth.uid()
     AND public.workspace_role(OLD.workspace_id, auth.uid()) IN ('owner', 'admin') THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'social_accounts: a WhatsApp account can be deleted only by the user who connected it, with workspace role admin or above'
    USING ERRCODE = '42501';
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_requires_connector_admin ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_delete_requires_connector_admin
  BEFORE DELETE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_delete_requires_connector_admin();

-- THE OWNER MUST READ public.workspaces WITHOUT RLS, or the trigger fails open.
--
-- The trigger's workspace test is a SELECT on public.workspaces. The workspaces
-- SELECT policy is "to authenticated" only, so a function owner that is subject
-- to RLS sees no row for a workspace it does not own: the test would answer
-- "this workspace is gone" for every row, and the trigger would wave every
-- delete through. The trigger is SECURITY DEFINER, so it reads as its owner.
--
-- So the apply refuses to install the trigger unless that owner is exempt from
-- RLS on public.workspaces: a superuser, a role with BYPASSRLS, or the table
-- owner itself with RLS not forced. An aborted apply is recoverable; a trigger
-- that lets every delete through is not.
--
-- The same query is asserted by the suite (K1), so the harness proves the
-- precondition rather than restating it.
DO $owner_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_proc function
      JOIN pg_roles owner_role ON owner_role.rolname = pg_get_userbyid(function.proowner)
      JOIN pg_class workspaces
        ON workspaces.relname = 'workspaces'
       AND workspaces.relnamespace = 'public'::regnamespace
     WHERE function.oid = 'public.social_accounts_whatsapp_delete_requires_connector_admin()'::regprocedure
       AND (owner_role.rolsuper
            OR owner_role.rolbypassrls
            OR (workspaces.relowner = owner_role.oid AND NOT workspaces.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'social_accounts: the delete trigger function must be owned by a role that reads public.workspaces without RLS (a superuser, a role with BYPASSRLS, or the owner of public.workspaces with RLS not forced). Refusing to install a trigger whose workspace test would fail open.'
      USING ERRCODE = '42501';
  END IF;
END;
$owner_check$;

CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_scope_client_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $function$
BEGIN
  -- current_user here, unlike the delete trigger: no cascade updates these
  -- columns, and a SECURITY DEFINER function that legitimately moves a row runs
  -- as its owner while its JWT role is still 'authenticated'. Those callers are
  -- trusted, as in whatsapp_scheduled_messages_client_guard.
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF (OLD.platform = 'whatsapp' OR NEW.platform = 'whatsapp')
     AND (NEW.platform IS DISTINCT FROM OLD.platform
          OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id) THEN
    RAISE EXCEPTION 'social_accounts: clients may not change the platform or workspace of a WhatsApp account'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_scope_client_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_scope_client_guard ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_scope_client_guard
  BEFORE UPDATE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_scope_client_guard();

COMMIT;
