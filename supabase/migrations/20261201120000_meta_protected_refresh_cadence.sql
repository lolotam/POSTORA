-- supabase/migrations/20261201120000_meta_protected_refresh_cadence.sql
--
-- Bookkeeping for the protected Page reconciliation cadence (issue #547).
--
-- WHY THIS EXISTS
--
--   A protected Facebook Page or Page-linked Instagram account is refreshed
--   by the Page reconciliation. On success that writer stores an EXPLICIT
--   NULL `token_expires_at`, because a Page token derived from a Facebook
--   User grant has no expiry of its own.
--
--   The scheduled sweep selects accounts with a NON-NULL expiry, so a
--   reconciled protected account was never selected again, and it was also
--   filtered out of the health population. Nothing refreshed it and nothing
--   watched it.
--
--   This migration adds the bookkeeping that a SECOND, separate selection
--   needs, plus one default-off rollout setting. It does NOT alter any
--   existing function or table: `tokenNeedsRefresh` keeps its meaning, and a
--   protected account with a KNOWN expiry stays on the existing 7-day rule
--   (the capability backfill in PR #540 depends on that path).
--
--   The table is NOT an authority. It holds no token, no scope and no
--   identity: a missing or stale row only makes an account due sooner.
--
-- TWO DEVIATIONS FROM THE PLAN IN #548, both deliberate
--
--   1. The rollout setting does NOT carry a `latch_expired_grant` key. The
--      owner decision of 2026-12-01 removed the latch path entirely: an
--      expired Facebook User grant on a protected account is REPORTED to the
--      admin and never latches `needs_reauth`. Shipping a flag that no code
--      reads would be a trap for whoever set it later, so the key is not
--      there at all.
--
--   2. The service check of the RPC is the repository's own established
--      idiom (see 20261114160000_analytics_legacy_bootstrap.sql):
--
--          auth.role() IS DISTINCT FROM 'service_role'
--          OR current_setting('role') NOT IN ('service_role','none')
--
--      JWT claims alone are insufficient: a caller that SET ROLEs away from
--      service while carrying service claims would otherwise pass. The
--      repository already refuses on exactly this shape.
--
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The bookkeeping table
-- ---------------------------------------------------------------------------
CREATE TABLE public.meta_protected_refresh_cadence (
  social_account_id uuid PRIMARY KEY,
  user_id           uuid NOT NULL,
  platform          text NOT NULL CHECK (platform IN ('facebook', 'instagram')),
  -- The last SUCCESSFUL reconciliation. The attempt marker is NOT this: it is
  -- stamped when a capture begins, so it also moves when the attempt defers.
  last_success_at   timestamptz CHECK (last_success_at IS NULL OR isfinite(last_success_at)),
  last_outcome      text NOT NULL CHECK (last_outcome IN
                      ('refreshed', 'committed_failure', 'deferred', 'local_failure', 'indeterminate', 'unsupported')),
  last_reason       text CHECK (last_reason IS NULL OR last_reason ~ '^[a-z][a-z0-9_]{0,99}$'),
  last_outcome_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The owner foreign key makes a cross-owner row impossible and removes the
  -- row with the account.
  FOREIGN KEY (social_account_id, user_id, platform)
    REFERENCES public.social_accounts (id, user_id, platform) ON DELETE CASCADE
);
CREATE INDEX meta_protected_refresh_cadence_due
  ON public.meta_protected_refresh_cadence (last_success_at NULLS FIRST);
CREATE INDEX meta_protected_refresh_cadence_owner
  ON public.meta_protected_refresh_cadence (user_id);

ALTER TABLE public.meta_protected_refresh_cadence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.meta_protected_refresh_cadence FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.meta_protected_refresh_cadence TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The one service-only writer
--
-- The service role may READ the table and may write ONLY through this RPC.
-- The caller is checked before anything is written, and the account must
-- belong to the owner that is passed in.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.record_meta_protected_refresh_outcome(
  p_user_id uuid, p_social_account_id uuid, p_outcome text, p_reason text,
  p_is_guard_deferral boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp SET lock_timeout = '2s' SET statement_timeout = '4s' AS $fn$
DECLARE v_platform text;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role'
     OR current_setting('role') NOT IN ('service_role','none') THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_SERVICE_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN
       ('refreshed', 'committed_failure', 'deferred', 'local_failure', 'indeterminate', 'unsupported')
     OR (p_reason IS NOT NULL AND p_reason !~ '^[a-z][a-z0-9_]{0,99}$') THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT a.platform INTO v_platform FROM public.social_accounts a
   WHERE a.id = p_social_account_id AND a.user_id = p_user_id
     AND a.platform IN ('facebook', 'instagram');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROTECTED_CADENCE_ACCOUNT_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.meta_protected_refresh_cadence AS c
    (social_account_id, user_id, platform, last_success_at, last_outcome, last_reason)
  VALUES (p_social_account_id, p_user_id, v_platform,
          CASE WHEN p_outcome = 'refreshed' THEN clock_timestamp() END,
          -- A guard deferral creates the row with a truthful deferred
          -- outcome; it never carries an attempt.
          p_outcome, p_reason)
  ON CONFLICT (social_account_id) DO UPDATE SET
    last_success_at = CASE WHEN EXCLUDED.last_outcome = 'refreshed'
                           THEN clock_timestamp() ELSE c.last_success_at END,
    -- The attempt evidence (last_outcome, last_reason) is written only by a
    -- REAL attempt. A guard deferral rotates the queue (last_outcome_at)
    -- and nothing else: a Story skip must never erase the record of a
    -- settled reconciliation attempt, and the health classifier may trust
    -- these two fields as attempt evidence.
    last_outcome    = CASE WHEN p_is_guard_deferral
                           THEN c.last_outcome ELSE EXCLUDED.last_outcome END,
    last_reason     = CASE WHEN p_is_guard_deferral
                           THEN c.last_reason ELSE EXCLUDED.last_reason END,
    last_outcome_at = clock_timestamp();
END;
$fn$;
REVOKE ALL ON FUNCTION public.record_meta_protected_refresh_outcome(uuid, uuid, text, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_meta_protected_refresh_outcome(uuid, uuid, text, text, boolean)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. The default-off rollout setting
--
-- `off` is the inert state: the merged code selects nothing, records
-- nothing, and leaves the health population exactly as it was. `report`
-- computes and reports without beginning a capture. `on` runs the cadence.
--
-- The reader parses this document strictly: an unknown key, a wrong type, an
-- `interval_days` outside 1..30 or a `max_per_run` outside 1..3 all read as
-- `off`.
-- ---------------------------------------------------------------------------
INSERT INTO public.app_settings (key, value, description) VALUES
  ('protected_page_refresh_cadence',
   '{"version":1,"mode":"off","interval_days":7,"max_per_run":1}',
   'Scheduled reconciliation of protected Page-linked Meta accounts with an unknown token expiry. mode: off | report | on')
ON CONFLICT (key) DO NOTHING;

NOTIFY pgrst, 'reload schema';
COMMIT;
