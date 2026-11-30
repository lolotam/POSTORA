-- ===========================================================================
-- WhatsApp account operation claim (issue #527 item 3, PR-A).
--
-- One exclusive, expiring claim per WhatsApp social_accounts row, taken
-- through SECURITY DEFINER functions, so that two operations on the same
-- number cannot overlap: a QR reconnect, a QR refresh, a pairing start, the
-- pairing poll's activation, the permanent delete and the Meta reconnect.
--
-- Plan:    docs/superpowers/plans/2026-11-30-whatsapp-account-operation-claim.md
--          (section 5 is this file, section 6.1 is the SQL suite).
-- Runbook: docs/runbooks/whatsapp-account-operation-claims-migration.md
-- Rollback: docs/runbooks/sql/20261130120000_whatsapp_account_operation_claim_rollback.sql
--
-- WHY A SEPARATE TABLE (NOT COLUMNS ON social_accounts):
--   Browser roles can update public.social_accounts under RLS, so a claim
--   column there could be cleared by the very connector the claim protects.
--   A dedicated table keeps RLS enabled with zero policies and zero browser
--   grants, so the write surface of social_accounts does not widen. This is
--   the same reason 20261120110000_youtube_refresh_lease.sql keeps its lease
--   in a table of its own, and the same reason it revoked SELECT from
--   service_role: a live claim_token must never be readable by anyone but
--   the holder that was given it.
--
-- THE RULES.
--   Exclusive   Any live claim refuses every other acquire, whatever the two
--               operations are. Two tabs starting a reconnect serialise too.
--   Scoped      The acquire matches the account row on platform = 'whatsapp'
--               and on the caller's user id and/or workspace id. A guessed
--               account id answers account_not_found and creates nothing.
--   Takeover    A claim whose expires_at has passed is overwritten by the
--               next acquire. No sweeper is needed: at most one stale row
--               exists per account, and it goes with the account.
--   Lock order  Every function locks the ACCOUNT row first and the CLAIM row
--               second. The account delete cascades in that order, and the
--               opposite order deadlocked head to head -- the reason
--               20261120130000_youtube_refresh_lease_fixes.sql exists. The
--               two-step lock is repeated in each function on purpose: a
--               shared helper would be a sixth function on a surface that
--               is deliberately five objects, and it would put the lock
--               order in a place a reader has to find before every call.
--   No reads    service_role holds no privilege on the table, only EXECUTE
--               on the functions.
--   TTL         The caller passes the TTL: 180 s for the operations whose
--               provider calls run for tens of seconds, 60 s for the short
--               ones. The function refuses a TTL outside 5..300 s.
--
-- THE RPC SIGNATURES ARE THE CONTRACT. The parameter lists below are the
-- named arguments the edge functions pass through PostgREST, and they are
-- fixed by the plan of issue #527 item 3. Adding a parameter to one of them
-- changes the RPC contract for every caller, so the parameter lists are not
-- to be reshaped for style.
--
-- THE FENCED WRITES. The two writes that matter are fenced by the claim
-- token inside SQL, so a holder that lost its claim cannot write:
--   save_whatsapp_pairing_with_claim   writes the QR and the connection
--                                       state and releases the claim in one
--                                       transaction.
--   delete_whatsapp_account_with_claim repeats the whole delete rule of
--                                       20261129120000 in SQL and removes
--                                       the row. A foreign-key violation
--                                       (23503) is raised, never caught.
--
-- THE NEW TRIGGER. social_accounts_whatsapp_delete_respects_operation_claim
-- refuses a browser-JWT DELETE of a WhatsApp row while a claim on it is live
-- (SQLSTATE 55P03). It is a SEPARATE trigger, and the two live triggers of
-- 20261129120000 are NOT edited by this file.
--
-- The BEFORE DELETE triggers on social_accounts, in firing order (Postgres
-- fires the BEFORE triggers of one event in name order):
--   social_accounts_whatsapp_delete_requires_connector_admin
--       the permission rule of 20261129120000. Judged FIRST, because
--       "requires" sorts before "respects". Not edited by this file, so its
--       refusal is unchanged, and the new trigger can only refuse more,
--       never allow more.
--   social_accounts_whatsapp_delete_respects_operation_claim
--       the new one.
--   whatsapp_scheduled_drop_resting_on_account_delete
--       not edited. It drops the scheduled messages of the account.
--   youtube_upload_terminalize_account_sessions
--       not edited. It terminalizes the upload sessions of the account.
--
-- The BEFORE UPDATE trigger social_accounts_whatsapp_scope_client_guard is
-- untouched too: none of the new functions updates social_accounts, and
-- SELECT ... FOR UPDATE fires no trigger.
--
-- INERT ON ITS OWN. Nothing calls the new functions until PR-B lands, so no
-- claim row ever exists and the new trigger refuses nothing. A browser
-- cascade onto a claimed row is refused for at most the TTL, and the retry
-- succeeds.
--
-- APPLY AS supabase_admin WITH ON_ERROR_STOP=1. This stack's migration role
-- is supabase_admin, and a REVOKE issued by a non-owner is a WARNING that
-- changes nothing, so the role this runs as is load-bearing.
--
-- Rollback (no data is changed by this migration):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_respects_operation_claim ON public.social_accounts;
--   DROP FUNCTION IF EXISTS public.social_accounts_whatsapp_delete_respects_operation_claim();
--   DROP FUNCTION IF EXISTS public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean);
--   DROP FUNCTION IF EXISTS public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text);
--   DROP FUNCTION IF EXISTS public.release_whatsapp_account_operation_claim(uuid, uuid);
--   DROP FUNCTION IF EXISTS public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid);
--   DROP TABLE IF EXISTS public.whatsapp_account_operation_claims;
--   COMMIT;
--
-- Run the rollback only after the edge code of PR-B is reverted and synced;
-- otherwise every reconnect and delete fails with 500. The claim table holds
-- only claims of at most 300 s, so the rollback loses no data.
-- ===========================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. The claim table: at most one operation claim per WhatsApp account.
--
-- No index on expires_at: nothing sweeps expired claims. A stale claim is
-- overwritten by the next acquire and otherwise disappears with its account,
-- so the primary key is the only access path this table ever needs.
-- ---------------------------------------------------------------------------
CREATE TABLE public.whatsapp_account_operation_claims (
  social_account_id uuid PRIMARY KEY
                      REFERENCES public.social_accounts (id) ON DELETE CASCADE,
  operation         text NOT NULL,
  claim_token       uuid NOT NULL,
  holder_user_id    uuid,
  holder_source     text NOT NULL,
  acquired_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at        timestamptz NOT NULL,
  CONSTRAINT whatsapp_account_operation_claims_operation_check
    CHECK (operation IN ('pairing', 'delete', 'meta_reconnect')),
  CONSTRAINT whatsapp_account_operation_claims_source_check
    CHECK (char_length(holder_source) BETWEEN 1 AND 64),
  CONSTRAINT whatsapp_account_operation_claims_deadline_check
    CHECK (expires_at > acquired_at)
);

COMMENT ON TABLE public.whatsapp_account_operation_claims IS
  'Service-only per-account claim serialising WhatsApp account operations '
  '(pairing, delete, meta_reconnect). Kept separate from '
  'public.social_accounts so the owner write surface of social_accounts '
  'does not widen. Mutated only through the claim RPCs; a live claim_token '
  'is readable by nobody but the holder that was given it.';

-- ---------------------------------------------------------------------------
-- 2. acquire_whatsapp_account_operation_claim
--
-- p_user_id and p_workspace_id are the SCOPE the caller's claim is bound to:
-- the account row must match them, so a guessed account id creates nothing.
-- p_holder_user_id is the acting user, recorded for diagnosis only; the
-- partner path has no user and passes NULL.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.acquire_whatsapp_account_operation_claim(
  p_account_id     uuid,
  p_operation      text,
  p_holder_source  text,
  p_ttl_seconds    integer,
  p_user_id        uuid DEFAULT NULL,
  p_workspace_id   uuid DEFAULT NULL,
  p_holder_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_held    public.whatsapp_account_operation_claims%ROWTYPE;
  v_token   uuid;
  v_now     timestamptz;
  v_expires timestamptz;
BEGIN
  IF p_account_id IS NULL
     OR p_operation IS NULL
     OR p_operation NOT IN ('pairing', 'delete', 'meta_reconnect')
     OR p_holder_source IS NULL
     OR char_length(p_holder_source) NOT BETWEEN 1 AND 64
     OR p_ttl_seconds IS NULL OR p_ttl_seconds < 5 OR p_ttl_seconds > 300
     OR (p_user_id IS NULL AND p_workspace_id IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  -- Account row FIRST, claim row second: the order the account delete
  -- cascades in. Locking the account row also serialises two concurrent
  -- first-time acquires, so the contender that waits is decided on committed
  -- state and its stamps are captured after the wait.
  PERFORM 1
     FROM public.social_accounts AS sa
    WHERE sa.id = p_account_id
      AND sa.platform = 'whatsapp'
      AND (p_user_id IS NULL OR sa.user_id = p_user_id)
      AND (p_workspace_id IS NULL OR sa.workspace_id = p_workspace_id)
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_not_found');
  END IF;

  -- The expiry decision runs on the locked claim row, so it is made on
  -- committed state and never on a row another transaction still holds.
  SELECT c.* INTO v_held
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF FOUND AND v_held.expires_at > clock_timestamp() THEN
    -- Never return the live holder's claim_token.
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_held',
      'operation', v_held.operation, 'expires_at', v_held.expires_at);
  END IF;

  -- Stamped after both lock waits, so a claim is never born partly expired.
  v_token   := gen_random_uuid();
  v_now     := clock_timestamp();
  v_expires := v_now + make_interval(secs => p_ttl_seconds);

  -- Atomic insert-or-takeover. The account-row lock above already serialised
  -- the acquirers of this account, so the only row this insert can meet is
  -- the one read above: a live claim returned claim_held, and an expired one
  -- is the takeover. The ON CONFLICT clause stays as a belt for a row
  -- committed between the locked read and this insert, and re-stamps from
  -- the fresh clocks above.
  INSERT INTO public.whatsapp_account_operation_claims (
    social_account_id, operation, claim_token, holder_user_id, holder_source,
    acquired_at, expires_at
  )
  VALUES (p_account_id, p_operation, v_token, p_holder_user_id, p_holder_source,
          v_now, v_expires)
  ON CONFLICT (social_account_id) DO UPDATE
     SET operation      = EXCLUDED.operation,
         claim_token    = EXCLUDED.claim_token,
         holder_user_id = EXCLUDED.holder_user_id,
         holder_source  = EXCLUDED.holder_source,
         acquired_at    = EXCLUDED.acquired_at,
         expires_at     = EXCLUDED.expires_at;

  RETURN jsonb_build_object('ok', true, 'claim_token', v_token, 'expires_at', v_expires);
END
$function$;

COMMENT ON FUNCTION public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid) IS
  'Service-only. Acquires the exclusive operation claim of a WhatsApp '
  'social_accounts row, scoped to the caller''s user id and/or workspace '
  'id, taking over an expired claim if present. The expiry decision runs on '
  'the locked claim row and the stamps are captured after the lock wait, so '
  'a contender that waited is never handed a pre-elapsed window. Returns '
  '{ok:true, claim_token, expires_at} or {ok:false, reason}.';

-- ---------------------------------------------------------------------------
-- 3. release_whatsapp_account_operation_claim
--
-- The deliberate exception to the lock order: a release touches only the
-- claim row. It is therefore forbidden to write anything after it, or a
-- write that followed a release would race the next holder.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_whatsapp_account_operation_claim(
  p_account_id  uuid,
  p_claim_token uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL THEN
    RETURN false;
  END IF;

  DELETE FROM public.whatsapp_account_operation_claims
   WHERE social_account_id = p_account_id
     AND claim_token = p_claim_token;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END
$function$;

COMMENT ON FUNCTION public.release_whatsapp_account_operation_claim(uuid, uuid) IS
  'Service-only. Releases a WhatsApp account operation claim only when the '
  'caller presents the matching claim_token. Touches the claim row alone, so '
  'no write may follow it.';

-- ---------------------------------------------------------------------------
-- 4. save_whatsapp_pairing_with_claim
--
-- The fenced QR save: it writes the pairing row and releases the claim in
-- one transaction, so the QR can never be written by a holder that has
-- already lost the account.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_whatsapp_pairing_with_claim(
  p_account_id  uuid,
  p_claim_token uuid,
  p_qr          text,
  p_state       text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_claim public.whatsapp_account_operation_claims%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  -- Account row first, claim row second: the deletion order.
  PERFORM 1 FROM public.social_accounts AS sa
    WHERE sa.id = p_account_id AND sa.platform = 'whatsapp'
    FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'account_not_found');
  END IF;

  SELECT c.* INTO v_claim
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF NOT FOUND
     OR v_claim.claim_token <> p_claim_token
     OR v_claim.operation <> 'pairing'
     OR v_claim.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost');
  END IF;

  UPDATE public.whatsapp_evolution_instances AS i
     SET last_qr = p_qr,
         last_connection_state = COALESCE(p_state, i.last_connection_state)
   WHERE i.social_account_id = p_account_id;
  IF NOT FOUND THEN
    -- The claim stays; the caller releases it.
    RETURN jsonb_build_object('ok', false, 'reason', 'instance_not_found');
  END IF;

  DELETE FROM public.whatsapp_account_operation_claims
   WHERE social_account_id = p_account_id
     AND claim_token = p_claim_token;

  RETURN jsonb_build_object('ok', true);
END
$function$;

COMMENT ON FUNCTION public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text) IS
  'Service-only. Writes the Evolution QR and connection state of a WhatsApp '
  'account fenced on a live, matching pairing claim, and releases the claim '
  'in the same transaction.';

-- ---------------------------------------------------------------------------
-- 5. delete_whatsapp_account_with_claim
--
-- The fenced permanent delete. It repeats the whole delete rule of
-- 20261129120000 in SQL: the row's user_id is p_user_id, its workspace_id is
-- p_workspace_id, and the workspace role of p_user_id there is owner or
-- admin. That rule is stricter than the edge code it replaces, not looser.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_whatsapp_account_with_claim(
  p_account_id       uuid,
  p_claim_token      uuid,
  p_user_id          uuid,
  p_workspace_id     uuid,
  p_connection_mode  text,
  p_require_inactive boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_account RECORD;
  v_claim   public.whatsapp_account_operation_claims%ROWTYPE;
BEGIN
  IF p_account_id IS NULL OR p_claim_token IS NULL OR p_user_id IS NULL
     OR p_workspace_id IS NULL OR p_require_inactive IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  -- Account row first, claim row second: the deletion order.
  SELECT sa.user_id, sa.workspace_id, sa.connection_mode, sa.is_active
    INTO v_account
    FROM public.social_accounts AS sa
   WHERE sa.id = p_account_id AND sa.platform = 'whatsapp'
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_deleted');
  END IF;

  SELECT c.* INTO v_claim
    FROM public.whatsapp_account_operation_claims AS c
   WHERE c.social_account_id = p_account_id
     FOR UPDATE;
  IF NOT FOUND
     OR v_claim.claim_token <> p_claim_token
     OR v_claim.operation <> 'delete'
     OR v_claim.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost');
  END IF;

  -- The delete rule of 20261129120000, repeated here: the connector, holding
  -- owner or admin in the row's workspace.
  IF v_account.user_id IS DISTINCT FROM p_user_id
     OR v_account.workspace_id IS DISTINCT FROM p_workspace_id
     OR COALESCE(public.workspace_role(p_workspace_id, p_user_id)::text, '')
          NOT IN ('owner', 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorised');
  END IF;

  -- The mode read at authorisation is pinned, NULL included.
  IF v_account.connection_mode IS DISTINCT FROM p_connection_mode
     OR (p_require_inactive AND v_account.is_active) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_deleted');
  END IF;

  -- The cascade removes the claim row with the account. A foreign-key
  -- violation (23503) is raised to the caller, never caught here.
  DELETE FROM public.social_accounts WHERE id = p_account_id;

  RETURN jsonb_build_object('ok', true);
END
$function$;

COMMENT ON FUNCTION public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean) IS
  'Service-only. Removes a WhatsApp social_accounts row fenced on a live, '
  'matching delete claim, repeating the connector-and-admin delete rule of '
  '20261129120000 in SQL. A foreign-key violation is raised, not caught.';

-- ---------------------------------------------------------------------------
-- 6. The new BEFORE DELETE trigger.
--
-- A browser-JWT DELETE of a WhatsApp row is refused while a claim on that
-- row is live, so a bundle older than the current one cannot delete the
-- account under an in-flight operation. The permission trigger of
-- 20261129120000 is judged first (name order), and this trigger can only
-- refuse more.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
BEGIN
  IF OLD.platform IS DISTINCT FROM 'whatsapp' THEN
    RETURN OLD;
  END IF;

  -- Same test as social_accounts_whatsapp_delete_requires_connector_admin:
  -- only a browser JWT is judged. Service-role code deletes through
  -- delete_whatsapp_account_with_claim, which checks the claim itself.
  IF coalesce(auth.role(), '') NOT IN ('authenticated', 'anon') THEN
    RETURN OLD;
  END IF;

  -- Wait for an acquire that is committing, then look with a fresh snapshot.
  PERFORM 1 FROM public.social_accounts AS sa WHERE sa.id = OLD.id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_account_operation_claims AS c
     WHERE c.social_account_id = OLD.id
       AND c.expires_at > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'social_accounts: another operation is in progress on this WhatsApp account'
      USING ERRCODE = '55P03';
  END IF;

  RETURN OLD;
END
$function$;

REVOKE ALL ON FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS social_accounts_whatsapp_delete_respects_operation_claim
  ON public.social_accounts;
CREATE TRIGGER social_accounts_whatsapp_delete_respects_operation_claim
  BEFORE DELETE ON public.social_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.social_accounts_whatsapp_delete_respects_operation_claim();

COMMENT ON TRIGGER social_accounts_whatsapp_delete_respects_operation_claim
  ON public.social_accounts IS
  'Refuses a browser-JWT DELETE of a WhatsApp row while an operation claim '
  'on it is live (SQLSTATE 55P03). Judged after '
  'social_accounts_whatsapp_delete_requires_connector_admin, which keeps '
  'the permission rule first. Service-role deletes are not judged here.';

-- THE TRIGGER'S OWNER MUST READ THE CLAIMS TABLE WITHOUT RLS, or the
-- trigger fails open.
--
-- The trigger's claim test is a SELECT on
-- public.whatsapp_account_operation_claims. That table has RLS enabled and
-- carries no policy, so a function owner that is subject to RLS sees no row:
-- the test would answer "no claim" for every account and the trigger would
-- wave every delete through. The trigger is SECURITY DEFINER, so it reads as
-- its owner.
--
-- So the apply refuses to install the trigger unless that owner is exempt
-- from RLS on the claims table: a superuser, a role with BYPASSRLS, or the
-- table owner itself with RLS not forced. An aborted apply is recoverable; a
-- trigger that lets every delete through is not.
--
-- The same query is asserted by the suite, so the harness proves the
-- precondition rather than restating it.
DO $owner_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_proc function
      JOIN pg_roles owner_role ON owner_role.rolname = pg_get_userbyid(function.proowner)
      JOIN pg_class claims
        ON claims.relname = 'whatsapp_account_operation_claims'
       AND claims.relnamespace = 'public'::regnamespace
     WHERE function.oid = 'public.social_accounts_whatsapp_delete_respects_operation_claim()'::regprocedure
       AND (owner_role.rolsuper
            OR owner_role.rolbypassrls
            OR (claims.relowner = owner_role.oid AND NOT claims.relforcerowsecurity))
  ) THEN
    RAISE EXCEPTION 'social_accounts: the operation-claim delete trigger function must be owned by a role that reads public.whatsapp_account_operation_claims without RLS (a superuser, a role with BYPASSRLS, or the owner of the claims table with RLS not forced). Refusing to install a trigger whose claim test would fail open.'
      USING ERRCODE = '42501';
  END IF;
END;
$owner_check$;

-- ---------------------------------------------------------------------------
-- 7. Privileges.
--
-- Load-bearing: this stack has ALTER DEFAULT PRIVILEGES toward the browser
-- roles, so every REVOKE below is mandatory. A table created by
-- supabase_admin is granted to anon, authenticated and service_role before
-- this file runs, and a function created by supabase_admin is granted
-- EXECUTE to the same three.
--
-- The table holds no privilege for anyone: access is through the functions.
-- service_role gets EXECUTE on the four RPCs and nothing else, so it cannot
-- read a live claim_token.
-- ---------------------------------------------------------------------------
ALTER TABLE public.whatsapp_account_operation_claims ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.whatsapp_account_operation_claims
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_whatsapp_account_operation_claim(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.release_whatsapp_account_operation_claim(uuid, uuid)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 8. Boundary self-check: fail the migration rather than ship an open door.
-- ---------------------------------------------------------------------------
DO $assert_boundary$
BEGIN
  ASSERT (SELECT c.relrowsecurity FROM pg_class AS c
           WHERE c.oid = 'public.whatsapp_account_operation_claims'::regclass),
    'whatsapp_account_operation_claims must have RLS enabled';
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'whatsapp_account_operation_claims'
  ), 'whatsapp_account_operation_claims must carry no policy';
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_class c, aclexplode(c.relacl) x
     WHERE c.oid = 'public.whatsapp_account_operation_claims'::regclass
       AND x.grantee = 0
  ), 'PUBLIC must hold no privilege on whatsapp_account_operation_claims';
  ASSERT NOT has_table_privilege('authenticated', 'public.whatsapp_account_operation_claims', 'SELECT')
     AND NOT has_table_privilege('anon', 'public.whatsapp_account_operation_claims', 'SELECT')
     AND NOT has_table_privilege('service_role', 'public.whatsapp_account_operation_claims', 'SELECT'),
    'no role may read whatsapp_account_operation_claims directly';
  ASSERT NOT has_table_privilege('anon', 'public.whatsapp_account_operation_claims', 'INSERT')
     AND NOT has_table_privilege('anon', 'public.whatsapp_account_operation_claims', 'UPDATE')
     AND NOT has_table_privilege('anon', 'public.whatsapp_account_operation_claims', 'DELETE')
     AND NOT has_table_privilege('authenticated', 'public.whatsapp_account_operation_claims', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.whatsapp_account_operation_claims', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.whatsapp_account_operation_claims', 'DELETE')
     AND NOT has_table_privilege('service_role', 'public.whatsapp_account_operation_claims', 'INSERT')
     AND NOT has_table_privilege('service_role', 'public.whatsapp_account_operation_claims', 'UPDATE')
     AND NOT has_table_privilege('service_role', 'public.whatsapp_account_operation_claims', 'DELETE'),
    'no role may write whatsapp_account_operation_claims directly';
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
     WHERE p.oid IN (
       'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)'::regprocedure,
       'public.release_whatsapp_account_operation_claim(uuid, uuid)'::regprocedure,
       'public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)'::regprocedure,
       'public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)'::regprocedure,
       'public.social_accounts_whatsapp_delete_respects_operation_claim()'::regprocedure)
       AND x.grantee = 0
  ), 'PUBLIC must hold no EXECUTE on the WhatsApp operation claim functions';
  ASSERT NOT has_function_privilege('anon',
           'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon',
           'public.release_whatsapp_account_operation_claim(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon',
           'public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)', 'EXECUTE')
     AND NOT has_function_privilege('anon',
           'public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated',
           'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated',
           'public.release_whatsapp_account_operation_claim(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated',
           'public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated',
           'public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)', 'EXECUTE'),
    'the browser roles must hold no EXECUTE on the WhatsApp operation claim RPCs';
  ASSERT has_function_privilege('service_role',
           'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)', 'EXECUTE')
     AND has_function_privilege('service_role',
           'public.release_whatsapp_account_operation_claim(uuid, uuid)', 'EXECUTE')
     AND has_function_privilege('service_role',
           'public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)', 'EXECUTE')
     AND has_function_privilege('service_role',
           'public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)', 'EXECUTE'),
    'service_role must be able to execute the WhatsApp operation claim RPCs';
  ASSERT (SELECT bool_and(COALESCE(p.prosecdef AND 'search_path=public, pg_temp' = ANY (p.proconfig), false))
            FROM pg_proc p
           WHERE p.oid IN (
             'public.acquire_whatsapp_account_operation_claim(uuid, text, text, integer, uuid, uuid, uuid)'::regprocedure,
             'public.release_whatsapp_account_operation_claim(uuid, uuid)'::regprocedure,
             'public.save_whatsapp_pairing_with_claim(uuid, uuid, text, text)'::regprocedure,
             'public.delete_whatsapp_account_with_claim(uuid, uuid, uuid, uuid, text, boolean)'::regprocedure,
             'public.social_accounts_whatsapp_delete_respects_operation_claim()'::regprocedure)),
    'every WhatsApp operation claim function must be SECURITY DEFINER with pinned search_path';

  -- The trigger and its owner, without which the claim test would fail open.
  ASSERT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.social_accounts'::regclass
       AND tgname = 'social_accounts_whatsapp_delete_respects_operation_claim'
       AND tgenabled = 'O'
       AND NOT tgisinternal
  ), 'the operation-claim delete trigger must exist on social_accounts and be enabled';
  ASSERT (
    SELECT position('BEFORE DELETE' in pg_get_triggerdef(t.oid)) > 0
      FROM pg_trigger t
     WHERE t.tgrelid = 'public.social_accounts'::regclass
       AND t.tgname = 'social_accounts_whatsapp_delete_respects_operation_claim'
  ), 'the operation-claim trigger must fire on BEFORE DELETE';
  ASSERT EXISTS (
    SELECT 1
      FROM pg_proc function
      JOIN pg_roles owner_role ON owner_role.rolname = pg_get_userbyid(function.proowner)
      JOIN pg_class claims
        ON claims.relname = 'whatsapp_account_operation_claims'
       AND claims.relnamespace = 'public'::regnamespace
     WHERE function.oid = 'public.social_accounts_whatsapp_delete_respects_operation_claim()'::regprocedure
       AND (owner_role.rolsuper
            OR owner_role.rolbypassrls
            OR (claims.relowner = owner_role.oid AND NOT claims.relforcerowsecurity))
  ), 'the operation-claim trigger owner must read the claims table without RLS';

  -- The two live triggers of 20261129120000 must still be there: this file
  -- adds a trigger, it does not replace one.
  ASSERT (
    SELECT count(*) = 2
      FROM pg_trigger
     WHERE tgrelid = 'public.social_accounts'::regclass
       AND tgname IN ('social_accounts_whatsapp_delete_requires_connector_admin',
                      'social_accounts_whatsapp_scope_client_guard')
       AND tgenabled = 'O'
       AND NOT tgisinternal
  ), 'the two live WhatsApp delete triggers of 20261129120000 must still exist and be enabled';
END
$assert_boundary$;

COMMIT;
