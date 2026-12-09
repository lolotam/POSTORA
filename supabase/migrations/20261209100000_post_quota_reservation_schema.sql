-- ============================================================================
-- PR 1, step 1 of 5: the schema step, in ONE short transaction.
--
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        §4.7 (SQL objects + production order), §4.2, §4.4, §4.5, §4.8, §4.10.
--
-- WHAT THIS MIGRATION DOES
--   1. four server-owned columns on public.posts;
--   2. the post_tiktok_retry_additions table;
--   3. the posts_created_at_not_null check (NOT VALID: validated in step 5);
--   4. partner_api_posts.post_id -> posts(id) becomes DEFERRABLE, so the partner
--      create can be ONE insert with its final scheduled_at (§4.7);
--   5. every function of §4.7, plus the three trigger functions;
--   6. the four triggers of §8;
--   7. the two app_settings rows, INERT: creation_date, guard off, cap off;
--   8. the grants and revokes of §4.7 and §8.
--
-- WHAT IT DOES NOT DO
--   * It does not scan or rewrite public.posts. Every statement is catalog-only
--     (the partner_api_posts foreign key is validated against a table that has
--     one row per partner post, not against posts).
--   * It does not enable anything. post_quota_rollout stays
--     {"mode":"creation_date","public_guard":false} and tiktok_daily_post_cap
--     stays {"enabled":false,"limit":10}, so the legacy insert trigger keeps
--     enforcing today's rule and every refusal of §4.9 stays switched off.
--
-- LOCKING
--   SET lock_timeout = '3s' (not SET LOCAL: a migration applied by the
--   Supabase CLI is wrapped in a transaction, where SET LOCAL is right, but the
--   db-harness applies a file with psql outside any transaction, where SET
--   LOCAL only warns and does nothing. Plain SET is transaction-scoped under
--   the CLI and session-scoped under psql, and each psql run is its own
--   session, so both appliers get the same bound). The step is rehearsed on
--   staging under the same bound before production (§7 step 2).
--
-- OWNERSHIP
--   Every new function is owned by supabase_admin, the role the self-hosted
--   stack applies migrations as, so SECURITY DEFINER means the same thing in
--   staging and in production.
--
-- SEARCH PATH
--   Every NEW function pins `search_path = public, pg_temp`. The functions
--   that already existed keep the search_path their own suite asserts
--   (request_immediate_publish, request_post_retry and
--   claim_post_action_processing keep `search_path = public`, pinned by
--   supabase/tests/publish_requests.sql), and their bodies are otherwise
--   unchanged.
-- ============================================================================

SET lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- 1. The four server-owned columns on public.posts
-- ---------------------------------------------------------------------------
-- All nullable, no default: a catalog-only ALTER, so no row is rewritten and
-- no statement scans posts. The compute trigger fills them from the first
-- write on; the backfill (step 2) fills the rows nobody writes.
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS reservation_at timestamptz;
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS tiktok_reserved_account_ids uuid[];
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS retry_request_at timestamptz;
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS reservation_rule_version smallint;

COMMENT ON COLUMN public.posts.reservation_at IS
  'Server-owned. The instant at which this row holds a post-quota slot. NULL means the row holds none (it is parked). Written only by posts_compute_reservation().';
COMMENT ON COLUMN public.posts.tiktok_reserved_account_ids IS
  'Server-owned. The TikTok destinations this row reserved. ''{}'' means "not a TikTok post"; NULL means "TikTok post, original targets not proven". Written only by posts_compute_reservation().';
COMMENT ON COLUMN public.posts.retry_request_at IS
  'Server-owned. The attempt identity of a queued retry. Written only by request_post_retry(); pinned against the browser by posts_guard_public_write().';
COMMENT ON COLUMN public.posts.reservation_rule_version IS
  'Server-owned. Which reservation rule produced reservation_at. NULL means the row has never been computed (a legacy row).';

-- ---------------------------------------------------------------------------
-- 2. The retry additions table (§4.8)
-- ---------------------------------------------------------------------------
-- A TikTok destination that a retry added, charged to the day of the retry and
-- not to the post''s original day. Removed with the post; released when the
-- post ends failed; kept when it ends completed.
CREATE TABLE IF NOT EXISTS public.post_tiktok_retry_additions (
  post_id     uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  account_id  uuid NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_post_tiktok_retry_additions_account_day
  ON public.post_tiktok_retry_additions (account_id, reserved_at);

-- Service-role only, like every partner_* table: the edge function and the
-- definer functions are the sole readers and writers, and RLS with no policy
-- denies everything else.
ALTER TABLE public.post_tiktok_retry_additions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.post_tiktok_retry_additions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.post_tiktok_retry_additions TO service_role;

COMMENT ON TABLE public.post_tiktok_retry_additions IS
  'TikTok destinations a retry added to a post, charged to the day of the retry.';

-- ---------------------------------------------------------------------------
-- 3. The creation-date check, NOT VALID
-- ---------------------------------------------------------------------------
-- NOT VALID because the rows that predate it are not all clean yet: the
-- backfill (step 2) fills the missing creation dates and the constraint is
-- validated on its own (step 5). It is enforced on new rows and updates from
-- the moment it exists, which is why the guard trigger fills created_at.
DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'posts_created_at_not_null'
      AND conrelid = 'public.posts'::regclass
  ) THEN
    ALTER TABLE public.posts
      ADD CONSTRAINT posts_created_at_not_null CHECK (created_at IS NOT NULL) NOT VALID;
  END IF;
END
$check$;

COMMENT ON CONSTRAINT posts_created_at_not_null ON public.posts IS
  'Every post has a creation date. Installed NOT VALID and validated in a separate step after the backfill.';

-- ---------------------------------------------------------------------------
-- 4. The partner foreign key becomes deferrable (§4.7)
-- ---------------------------------------------------------------------------
-- The partner create becomes ONE insert with its final scheduled_at: the id is
-- allocated first, the binding row is written, then the post. That needs the
-- key to be checkable at the end of the transaction, so it becomes DEFERRABLE
-- INITIALLY IMMEDIATE (still immediate by default: only the function below
-- defers it, and it restores the mode before it returns).
--
-- The constraint name is read from the catalog, never assumed.
DO $fk$
DECLARE
  v_name text;
  v_def  text;
BEGIN
  SELECT c.conname, pg_get_constraintdef(c.oid)
    INTO v_name, v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.partner_api_posts'::regclass
     AND c.contype = 'f'
     AND c.conkey = ARRAY[
       (SELECT attnum FROM pg_attribute
         WHERE attrelid = 'public.partner_api_posts'::regclass AND attname = 'post_id')];

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'partner_api_posts: no foreign key on post_id -- apply 20260902150000 first';
  END IF;

  IF v_def ILIKE '%deferrable%' THEN
    RETURN;  -- already deferrable: re-running is a no-op
  END IF;

  EXECUTE format('ALTER TABLE public.partner_api_posts DROP CONSTRAINT %I', v_name);
  EXECUTE format(
    'ALTER TABLE public.partner_api_posts ADD CONSTRAINT %I FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE',
    v_name);
END
$fk$;

-- ---------------------------------------------------------------------------
-- 5. The two rollout settings, INERT (§4.10)
-- ---------------------------------------------------------------------------
-- Deployed = not enabled. The plan quota keeps running the legacy insert
-- trigger, every refusal of §4.9 stays off, and the TikTok cap stays off.
-- Only an admin can write app_settings, and the switch is changed by a
-- reviewed data-only migration on an owner card (§7 steps 4 and 5).
INSERT INTO public.app_settings (key, value, description)
VALUES (
  'post_quota_rollout',
  '{"mode":"creation_date","public_guard":false}'::jsonb,
  'Post-quota rollout switch. mode = creation_date | reservation; public_guard = the refusals of section 4.4 b are on. reservation only takes effect when the guard is on.'
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.app_settings (key, value, description)
VALUES (
  'tiktok_daily_post_cap',
  '{"enabled":false,"limit":10}'::jsonb,
  'TikTok daily cap per connected account. limit is clamped to 1..100 and falls back to 10 when the value is missing or malformed.'
)
ON CONFLICT (key) DO NOTHING;

-- ============================================================================
-- 6. The functions of §4.7
-- ============================================================================
-- Every function below: SET search_path = public, pg_temp, no dynamic SQL,
-- and REVOKE ALL ... FROM PUBLIC, anon, authenticated BEFORE any grant. This
-- schema's default privileges grant EXECUTE on every new public function to
-- anon and authenticated individually at creation time, so REVOKE FROM PUBLIC
-- alone would not remove them.

-- ---------------------------------------------------------------------------
-- 6.1 The setting helpers (§4.10)
-- ---------------------------------------------------------------------------
-- post_quota_mode() answers 'reservation' only when the mode says so AND the
-- guard is on, so the plan quota can never run in reservation mode without the
-- refusals it relies on. A missing or malformed value reads as
-- 'creation_date' with the guard off.
CREATE OR REPLACE FUNCTION public.post_quota_mode()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_value jsonb;
BEGIN
  SELECT value INTO v_value
    FROM public.app_settings
   WHERE key = 'post_quota_rollout';

  IF v_value IS NULL OR jsonb_typeof(v_value) <> 'object' THEN
    RETURN 'creation_date';
  END IF;

  -- A JSON boolean, not a cast of a string: 'yes'::boolean raises, and a
  -- malformed setting must read as the safe state, never raise.
  IF v_value ->> 'mode' = 'reservation'
     AND COALESCE(v_value -> 'public_guard' = 'true'::jsonb, false) THEN
    RETURN 'reservation';
  END IF;

  RETURN 'creation_date';
END;
$$;

COMMENT ON FUNCTION public.post_quota_mode() IS
  'The post-quota mode in force: ''reservation'' only when the setting says reservation AND the public guard is on, otherwise ''creation_date''.';

ALTER FUNCTION public.post_quota_mode() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_mode() FROM PUBLIC, anon, authenticated;
-- anon is granted as well: the INVOKER guard of section 4.4 a runs as anon
-- for an anonymous write and needs the flag.
GRANT EXECUTE ON FUNCTION public.post_quota_mode() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.post_public_guard_enabled()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_value jsonb;
BEGIN
  SELECT value INTO v_value
    FROM public.app_settings
   WHERE key = 'post_quota_rollout';

  IF v_value IS NULL OR jsonb_typeof(v_value) <> 'object' THEN
    RETURN false;
  END IF;

  RETURN COALESCE(v_value -> 'public_guard' = 'true'::jsonb, false);
END;
$$;

COMMENT ON FUNCTION public.post_public_guard_enabled() IS
  'True when the public-write refusals of section 4.4 b are switched on.';

ALTER FUNCTION public.post_public_guard_enabled() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_public_guard_enabled() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_public_guard_enabled() TO anon, authenticated, service_role;

-- The TikTok cap constant (§4.8). A bad edit can lower or raise the cap but
-- cannot remove it: the limit is clamped to 1..100 and falls back to 10.
CREATE OR REPLACE FUNCTION public.post_tiktok_daily_cap_setting()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_value   jsonb;
  v_limit   integer := 10;
  v_enabled boolean := false;
  v_raw     jsonb;
BEGIN
  SELECT value INTO v_value
    FROM public.app_settings
   WHERE key = 'tiktok_daily_post_cap';

  IF v_value IS NOT NULL AND jsonb_typeof(v_value) = 'object' THEN
    v_enabled := COALESCE(v_value -> 'enabled' = 'true'::jsonb, false);
    v_raw := v_value -> 'limit';
    -- WHY the shape is checked before the cast: a float (10.5), a number in
    -- scientific notation (1e50) and a number too large for an integer all
    -- raise on the cast, and a bad edit of the setting must never take the
    -- admission down. Only a plain integer of at most nine digits is read; any
    -- other shape falls back to the default of 10.
    IF jsonb_typeof(v_raw) = 'number'
       AND (v_raw #>> '{}') ~ '^-?[0-9]{1,9}$' THEN
      v_limit := GREATEST(1, LEAST(100, (v_raw #>> '{}')::integer));
    END IF;
  END IF;

  RETURN jsonb_build_object('enabled', v_enabled, 'limit', v_limit);
END;
$$;

COMMENT ON FUNCTION public.post_tiktok_daily_cap_setting() IS
  'The TikTok daily cap: {"enabled": bool, "limit": int}. The limit is clamped to 1..100 and falls back to 10.';

ALTER FUNCTION public.post_tiktok_daily_cap_setting() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_tiktok_daily_cap_setting() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_tiktok_daily_cap_setting() TO service_role;

-- ---------------------------------------------------------------------------
-- 6.2 The timezone (§4.6)
-- ---------------------------------------------------------------------------
-- A name of the form Area/Location, or exactly UTC. The abbreviations and the
-- POSIX strings Postgres accepts and Intl.DateTimeFormat does not are
-- rejected, so the database and the browser agree on the zone. Anything else
-- falls back to UTC, and the function never raises.
CREATE OR REPLACE FUNCTION public.post_quota_timezone(p_user_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tz text;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN 'UTC';
  END IF;

  SELECT preferred_timezone INTO v_tz
    FROM public.profiles
   WHERE id = p_user_id;

  IF v_tz IS NULL OR btrim(v_tz) = '' THEN
    RETURN 'UTC';
  END IF;

  v_tz := btrim(v_tz);

  IF v_tz = 'UTC' THEN
    RETURN 'UTC';
  END IF;

  -- WHY three segments are allowed: IANA has three-segment names such as
  -- America/Argentina/Buenos_Aires, and a two-segment-only rule rejects a
  -- zone the browser accepts. The POSIX and SystemV namespaces are rejected on
  -- purpose: they are not the zone the browser would resolve.
  IF v_tz !~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){1,2}$'
     OR v_tz ~ '^(posix|right|SystemV)/' THEN
    RETURN 'UTC';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = v_tz
  ) THEN
    RETURN 'UTC';
  END IF;

  RETURN v_tz;
END;
$$;

COMMENT ON FUNCTION public.post_quota_timezone(uuid) IS
  'The timezone of a user: an Area/Location name the browser also accepts, or UTC. Never raises.';

ALTER FUNCTION public.post_quota_timezone(uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_timezone(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_timezone(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 6.3 The TikTok targets (§4.8)
-- ---------------------------------------------------------------------------
-- Mirrors process-post: empty when tiktok is not among the platforms,
-- otherwise the user's active TikTok accounts, narrowed to
-- metadata.selected_account_ids when that is a non-empty array of uuids. A
-- non-array is treated as absent, exactly as partner_post_scheduled_emit does.
CREATE OR REPLACE FUNCTION public.post_tiktok_targets(
  p_user_id   uuid,
  p_platforms text[],
  p_metadata  jsonb
)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_selected jsonb;
  v_ids     uuid[];
  v_out     uuid[];
BEGIN
  IF p_user_id IS NULL OR p_platforms IS NULL OR NOT ('tiktok' = ANY (p_platforms)) THEN
    RETURN ARRAY[]::uuid[];
  END IF;

  v_selected := p_metadata -> 'selected_account_ids';

  IF jsonb_typeof(v_selected) = 'array' AND jsonb_array_length(v_selected) > 0 THEN
    -- A malformed id is dropped, not fatal: a schedule write must not be
    -- rolled back by a stray string in the selection.
    SELECT array_agg(t::uuid) INTO v_ids
      FROM (
        SELECT jsonb_array_elements_text(v_selected) AS t
      ) s
     WHERE s.t ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

    SELECT COALESCE(array_agg(sa.id), ARRAY[]::uuid[]) INTO v_out
      FROM public.social_accounts sa
     WHERE sa.id = ANY (v_ids)
       AND sa.user_id = p_user_id
       AND sa.platform = 'tiktok'
       AND sa.is_active;
  ELSE
    SELECT COALESCE(array_agg(sa.id), ARRAY[]::uuid[]) INTO v_out
      FROM public.social_accounts sa
     WHERE sa.user_id = p_user_id
       AND sa.platform = 'tiktok'
       AND sa.is_active;
  END IF;

  RETURN COALESCE(v_out, ARRAY[]::uuid[]);
END;
$$;

COMMENT ON FUNCTION public.post_tiktok_targets(uuid, text[], jsonb) IS
  'The TikTok destinations a post would publish to: the active TikTok accounts of the user, narrowed by metadata.selected_account_ids.';

ALTER FUNCTION public.post_tiktok_targets(uuid, text[], jsonb) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_tiktok_targets(uuid, text[], jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_tiktok_targets(uuid, text[], jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- 6.4 The shared plan-name helper (§4.9)
-- ---------------------------------------------------------------------------
-- The same subscription predicate and tie-breaker as effective_user_quotas(),
-- extracted so the refusal message names the plan the limit came from.
CREATE OR REPLACE FUNCTION public.post_plan_name(p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT sp.name
    FROM public.subscription_plans sp
   WHERE sp.id = (
     SELECT us.plan_id
       FROM public.user_subscriptions us
      WHERE us.user_id = p_user_id
        AND us.status IN ('active', 'past_due')
      ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
      LIMIT 1)
  UNION ALL
  SELECT sp.name
    FROM public.subscription_plans sp
   WHERE sp.slug = 'free'
     AND NOT EXISTS (
       SELECT 1 FROM public.user_subscriptions us
        WHERE us.user_id = p_user_id
          AND us.status IN ('active', 'past_due'))
   LIMIT 1;
$$;

COMMENT ON FUNCTION public.post_plan_name(uuid) IS
  'The name of the plan that carries a user''s entitlement, by the same predicate and tie-breaker as effective_user_quotas().';

ALTER FUNCTION public.post_plan_name(uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_plan_name(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_plan_name(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 6.5 The legacy classification (§4.7)
-- ---------------------------------------------------------------------------
-- The backfill classification, in one place, so the trigger and the backfill
-- give the same answer for a row nobody has written yet.
--
-- The evidence rule (Appendix A r4805463481): the pre-migration
-- metadata.retry_request is accepted ONLY together with server-written run
-- evidence -- a platform_posts row, or a linked review submission.
-- processing_started_at is NOT evidence: it was browser-writable, so a
-- browser could have written the pair that a naive rule would trust.
--
-- The TikTok targets (Appendix A r4805463501): every source is UNIONed, not
-- first-matched, because request_post_retry deletes the failed platform_posts
-- rows it replaces and a first-match rule would freeze an incomplete
-- allowlist and drop the failed account.
CREATE OR REPLACE FUNCTION public.post_legacy_reservation(p_post public.posts)
RETURNS TABLE (
  out_reservation_at      timestamptz,
  out_retry_request_at    timestamptz,
  out_tiktok_account_ids  uuid[],
  out_tiktok_proven       boolean,
  out_created_at          timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status    text;
  v_request   timestamptz;
  v_scheduled timestamptz;
  v_created   timestamptz;
  v_marker    timestamptz;
  v_has_run   boolean;
  v_has_review boolean;
  v_terminal  boolean;
  v_backfill_at timestamptz := now();
  v_created_at  timestamptz;
  v_queued_retry boolean := false;
  v_targets   uuid[];
BEGIN
  v_status    := p_post.status;
  v_request   := p_post.publish_requested_at;
  v_scheduled := p_post.scheduled_at;
  v_created   := p_post.created_at;

  -- The pre-migration retry marker. It is read only for a row that has never
  -- been computed, and it is never trusted on its own.
  BEGIN
    v_marker := (p_post.metadata -> 'retry_request' ->> 'requested_at')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format THEN
    -- A malformed marker reads as "no marker", never as a failure.
    v_marker := NULL;
  END;

  -- SERVER-WRITTEN run evidence.
  v_has_run := EXISTS (
    SELECT 1 FROM public.platform_posts pp WHERE pp.post_id = p_post.id
  );
  v_has_review := EXISTS (
    SELECT 1 FROM public.tiktok_review_submissions s WHERE s.post_id = p_post.id
  );

  v_terminal := v_status IN ('completed', 'failed');

  -- The creation date: a row without one is filled with the value its
  -- reservation falls back to (Appendix A r4805463460: every row with a
  -- missing creation date is covered, not only the rows with two).
  IF v_created IS NULL THEN
    IF v_terminal THEN
      v_created_at := COALESCE(p_post.posted_at, '2000-01-01 00:00:00+00'::timestamptz);
    ELSE
      v_created_at := v_backfill_at;
    END IF;
  ELSE
    v_created_at := v_created;
  END IF;

  -- The filled creation date. The compute trigger writes it back, so a row
  -- that predates the check always leaves the write with a creation date.
  out_created_at := v_created_at;

  -- The queued-retry test: the marker matches the request AND the row carries
  -- server-written run evidence.
  v_queued_retry := (v_request IS NOT NULL
                     AND v_marker IS NOT NULL
                     AND v_marker = v_request
                     AND (v_has_run OR v_has_review));

  IF v_queued_retry THEN
    -- A queued trusted retry: it keeps the day it was reserved for.
    out_reservation_at   := COALESCE(v_scheduled, v_created_at);
    out_retry_request_at := v_request;
  ELSIF v_request IS NOT NULL AND v_status IN ('pending', 'scheduled', 'processing') THEN
    -- An ordinary request: the day the request was accepted, even when the
    -- request is overdue.
    out_reservation_at   := v_request;
    out_retry_request_at := NULL;
  ELSIF v_status IN ('pending', 'scheduled') AND v_scheduled IS NOT NULL THEN
    -- No request, a schedule: the scheduled day.
    out_reservation_at   := v_scheduled;
    out_retry_request_at := NULL;
  ELSIF v_status IN ('pending', 'scheduled') AND NOT (v_has_run OR v_has_review) THEN
    -- No request, no schedule, no run evidence: PARKED. The partner''s
    -- unschedule and a partner draft both look like this and neither can
    -- publish.
    out_reservation_at   := NULL;
    out_retry_request_at := NULL;
  ELSIF v_status IN ('pending', 'scheduled') THEN
    -- No request, no schedule, but the row has run evidence (a result row, or
    -- a review submission that can still dispatch -- Appendix A r4805463492):
    -- it keeps its creation day.
    out_reservation_at   := v_created_at;
    out_retry_request_at := NULL;
  ELSE
    -- processing (without an ordinary request), completed, failed.
    out_reservation_at   := COALESCE(v_scheduled, v_created_at);
    out_retry_request_at := NULL;
  END IF;

  -- -----------------------------------------------------------------------
  -- The TikTok targets, by the table of section 4.7:
  --   * tiktok not among the platforms -> '{}';
  --   * pending or scheduled, and not a queued retry -> the accounts the
  --     dispatch would use;
  --   * processing, completed, failed, or a queued retry -> recovered from
  --     row-linked evidence, and NONE means NULL, never '{}'.
  -- -----------------------------------------------------------------------
  IF NOT ('tiktok' = ANY (COALESCE(p_post.platforms, ARRAY[]::text[]))) THEN
    out_tiktok_account_ids := ARRAY[]::uuid[];
    out_tiktok_proven := true;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_status IN ('pending', 'scheduled') AND NOT v_queued_retry THEN
    out_tiktok_account_ids := public.post_tiktok_targets(p_post.user_id, p_post.platforms, p_post.metadata);
    out_tiktok_proven := true;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT t ORDER BY t), ARRAY[]::uuid[]) INTO v_targets
    FROM (
      -- The surviving result rows of the post. Only an account of the owner
      -- that is a TikTok account can be a target (Appendix A r4805463501).
      SELECT pp.social_account_id AS t
        FROM public.platform_posts pp
        JOIN public.social_accounts sa
          ON sa.id = pp.social_account_id
         AND sa.user_id = p_post.user_id
         AND sa.platform = 'tiktok'
       WHERE pp.post_id = p_post.id
         AND pp.social_account_id IS NOT NULL
         AND pp.platform = 'tiktok'
      UNION
      -- The account of a linked review submission.
      SELECT s.social_account_id AS t
        FROM public.tiktok_review_submissions s
        JOIN public.social_accounts sa
          ON sa.id = s.social_account_id
         AND sa.user_id = p_post.user_id
         AND sa.platform = 'tiktok'
       WHERE s.post_id = p_post.id
         AND s.social_account_id IS NOT NULL
      UNION
      -- The accounts of a retry marker that carries run evidence.
      --
      -- WHY the id is filtered before the cast: a legacy marker is a browser
      -- written document, so a stray string in it must never abort the
      -- classification of the row. The CASE keeps the cast behind the test, so
      -- the cast is only ever evaluated on an id that is a uuid.
      SELECT e.account_id AS t
        FROM (
          SELECT sa.id AS account_id
            FROM jsonb_array_elements_text(
                   CASE WHEN jsonb_typeof(p_post.metadata -> 'retry_request' -> 'account_ids') = 'array'
                        THEN p_post.metadata -> 'retry_request' -> 'account_ids'
                        ELSE '[]'::jsonb
                   END) AS s(raw_id)
            JOIN public.social_accounts sa
              ON sa.id = CASE
                           WHEN s.raw_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                           THEN s.raw_id::uuid
                         END
             AND sa.user_id = p_post.user_id
             AND sa.platform = 'tiktok'
        ) e
       WHERE (v_has_run OR v_has_review)
    ) u
   WHERE t IS NOT NULL;

  IF v_targets IS NULL OR cardinality(v_targets) = 0 THEN
    -- No evidence at all: NULL, never '{}'. A row is never left to count as
    -- zero, and it appears in the enabling inventory of section 4.7.
    out_tiktok_account_ids := NULL;
    out_tiktok_proven := false;
  ELSE
    out_tiktok_account_ids := v_targets;
    out_tiktok_proven := true;
  END IF;

  RETURN NEXT;
END;
$$;

COMMENT ON FUNCTION public.post_legacy_reservation(posts) IS
  'The backfill classification of a row that has never been computed: its reservation, its retry marker and its recovered TikTok targets.';

ALTER FUNCTION public.post_legacy_reservation(posts) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_legacy_reservation(posts) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6.6 The counting predicate, in one place (§4.7)
-- ---------------------------------------------------------------------------
-- The one place the counting predicate is written: a row counts while
-- reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed'.
-- WHY the old signature is dropped: the fourth argument has a default, so the
-- old three-argument form would be an ambiguous overload for every existing
-- three-argument call.
DROP FUNCTION IF EXISTS public.post_quota_usage(uuid, date, text);

CREATE OR REPLACE FUNCTION public.post_quota_usage(
  p_user_id uuid,
  p_day     date,
  p_scope   text,
  p_exclude_post_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tz   text;
  v_count integer := 0;
  v_m0   date;
  v_m1   date;
BEGIN
  IF p_user_id IS NULL OR p_day IS NULL THEN
    RETURN 0;
  END IF;

  v_tz := public.post_quota_timezone(p_user_id);

  IF p_scope = 'monthly' THEN
    -- WHY the month is compared as a naive local calendar value on BOTH sides:
    -- `p_day::timestamp AT TIME ZONE v_tz` converts the midnight of the day
    -- into an instant and back, which shifts the month boundary for every
    -- zone east or west of UTC. The naive local month is the bucket.
    v_m0 := date_trunc('month', p_day)::date;
    v_m1 := (v_m0 + interval '1 month')::date;

    -- WHY the coarse instant bounds: the exact local filter above is not
    -- sargable, so the index cannot be used on reservation_at alone. The
    -- +-15h window is wider than any real UTC offset, so it never drops a
    -- row the exact filter would keep, and it lets the index do the work.
    SELECT count(*)::integer INTO v_count
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
       AND p.reservation_at >= (v_m0::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
       AND p.reservation_at <  (v_m1::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
       AND date_trunc('month', p.reservation_at AT TIME ZONE v_tz)
           = date_trunc('month', p_day::timestamp);
  ELSE
    SELECT count(*)::integer INTO v_count
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.reservation_at IS NOT NULL
       AND p.status IS DISTINCT FROM 'failed'
       AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
       AND p.reservation_at >= (p_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
       AND p.reservation_at <  ((p_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
       AND (p.reservation_at AT TIME ZONE v_tz)::date = p_day;
  END IF;

  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.post_quota_usage(uuid, date, text, uuid) IS
  'How many reservations a user holds in one bucket: scope ''daily'' (a local day) or ''monthly'' (a local month). p_exclude_post_id drops one post from the count.';

ALTER FUNCTION public.post_quota_usage(uuid, date, text, uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_usage(uuid, date, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_usage(uuid, date, text, uuid) TO service_role;

-- Today's counting rule, kept beside the reservation rule so the two are
-- never confused: a row counts while created_at is inside the bucket.
CREATE OR REPLACE FUNCTION public.post_quota_usage_creation_date(
  p_user_id uuid,
  p_scope   text
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN 0;
  END IF;

  IF p_scope = 'monthly' THEN
    SELECT count(*)::integer INTO v_count
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.created_at >= date_trunc('month', now());
  ELSE
    SELECT count(*)::integer INTO v_count
      FROM public.posts p
     WHERE p.user_id = p_user_id
       AND p.created_at >= date_trunc('day', now());
  END IF;

  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.post_quota_usage_creation_date(uuid, text) IS
  'Today''s counting rule: the posts of a user created inside the current UTC day or month.';

ALTER FUNCTION public.post_quota_usage_creation_date(uuid, text) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_usage_creation_date(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_usage_creation_date(uuid, text) TO service_role;

-- The TikTok scope of section 4.8: the reservations of one connected account
-- on one local day, plus the retry additions of that account on that day.
-- WHY the old signature is dropped: the fourth argument has a default, so the
-- old three-argument form would be an ambiguous overload for every existing
-- three-argument call.
DROP FUNCTION IF EXISTS public.post_tiktok_daily_usage(uuid, uuid, date);

CREATE OR REPLACE FUNCTION public.post_tiktok_daily_usage(
  p_user_id    uuid,
  p_account_id uuid,
  p_day        date,
  p_exclude_post_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tz   text;
  v_posts integer := 0;
  v_adds  integer := 0;
BEGIN
  IF p_user_id IS NULL OR p_account_id IS NULL OR p_day IS NULL THEN
    RETURN 0;
  END IF;

  v_tz := public.post_quota_timezone(p_user_id);

  -- WHY the coarse instant bounds: the exact local filter is not sargable, so
  -- the index on (user_id, reservation_at) cannot be used on its own. The
  -- +-15h window is wider than any real UTC offset, so it never drops a row
  -- the exact filter would keep.
  SELECT count(*)::integer INTO v_posts
    FROM public.posts p
   WHERE p.user_id = p_user_id
     AND p.reservation_at IS NOT NULL
     AND p.status IS DISTINCT FROM 'failed'
     AND (p_exclude_post_id IS NULL OR p.id <> p_exclude_post_id)
     AND p.reservation_at >= (p_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
     AND p.reservation_at <  ((p_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
     AND (p.reservation_at AT TIME ZONE v_tz)::date = p_day
     AND p.tiktok_reserved_account_ids IS NOT NULL
     AND p_account_id = ANY (p.tiktok_reserved_account_ids);

  SELECT count(*)::integer INTO v_adds
    FROM public.post_tiktok_retry_additions a
    JOIN public.posts p ON p.id = a.post_id
   WHERE p.user_id = p_user_id
     AND p.status IS DISTINCT FROM 'failed'
     AND (p_exclude_post_id IS NULL OR a.post_id <> p_exclude_post_id)
     AND a.account_id = p_account_id
     AND a.reserved_at >= (p_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours'
     AND a.reserved_at <  ((p_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours'
     AND (a.reserved_at AT TIME ZONE v_tz)::date = p_day;

  RETURN v_posts + v_adds;
END;
$$;

COMMENT ON FUNCTION public.post_tiktok_daily_usage(uuid, uuid, date, uuid) IS
  'How many reservations one connected TikTok account holds on one local day, posts and retry additions together. p_exclude_post_id drops one post from the count.';

ALTER FUNCTION public.post_tiktok_daily_usage(uuid, uuid, date, uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_tiktok_daily_usage(uuid, uuid, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_tiktok_daily_usage(uuid, uuid, date, uuid) TO service_role;

-- The first instant whose local date is after the bucket: the next local
-- midnight, corrected in both directions -- forward when the local midnight
-- does not exist, backward when it happens twice.
CREATE OR REPLACE FUNCTION public.post_quota_next_local_midnight(
  p_tz  text,
  p_day date
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_next_local timestamp;
  v_instant    timestamptz;
  v_guard      integer := 0;
BEGIN
  IF p_tz IS NULL OR p_day IS NULL THEN
    RETURN date_trunc('day', now()) + interval '1 day';
  END IF;

  v_next_local := (p_day::timestamp + interval '1 day');
  v_instant := v_next_local AT TIME ZONE p_tz;

  -- A local midnight that does not exist (the clock jumps forward): the
  -- conversion lands on the bucket day, so the first instant of the next day
  -- is later. Bounded, so a broken zone cannot spin.
  WHILE v_guard < 240
        AND (v_instant AT TIME ZONE p_tz)::date <= p_day LOOP
    v_instant := v_instant + interval '1 minute';
    v_guard := v_guard + 1;
  END LOOP;

  -- A local midnight that happens twice (the clock goes back): the first
  -- instant of the next day is earlier.
  WHILE v_guard < 480
        AND ((v_instant - interval '1 minute') AT TIME ZONE p_tz)::date > p_day LOOP
    v_instant := v_instant - interval '1 minute';
    v_guard := v_guard + 1;
  END LOOP;

  RETURN v_instant;
END;
$$;

COMMENT ON FUNCTION public.post_quota_next_local_midnight(text, date) IS
  'The first instant whose local date is after the given local day, in the given zone.';

ALTER FUNCTION public.post_quota_next_local_midnight(text, date) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_next_local_midnight(text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_next_local_midnight(text, date) TO service_role;

-- ---------------------------------------------------------------------------
-- 6.7 The quota answers (§4.9)
-- ---------------------------------------------------------------------------
-- post_quota_check_service() is the advisory answer for any user. In
-- creation_date mode it answers with today's rule (the creation-date counts
-- and the UTC day and month of the database), so the consumers carry no mode
-- logic of their own and PR 1 changes no answer.
CREATE OR REPLACE FUNCTION public.post_quota_check_service(
  p_user_id         uuid,
  p_at              timestamptz,
  p_exclude_post_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode        text := public.post_quota_mode();
  v_daily_limit integer;
  v_month_limit integer;
  v_ov_day      integer;
  v_ov_month    integer;
  v_limit_source text;
  v_plan_slug   text;
  v_plan_name   text;
  v_has_plan    boolean := false;
  v_unlimited   boolean;
  v_allowed     boolean;
  v_scope       text := 'daily';
  v_tz          text;
  v_raw_tz      text;
  v_tz_source   text := 'default';
  v_day         date;
  v_month       date;
  v_daily_used  integer := 0;
  v_month_used  integer := 0;
  v_resets_day    timestamptz;
  v_resets_month timestamptz;
  v_is_admin    boolean := false;
  v_cap         jsonb;
  v_cap_limit   integer := 0;
  v_tiktok      jsonb := '[]'::jsonb;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false, 'mode', v_mode, 'scope', 'daily',
      'unlimited', false, 'limit_source', 'fallback',
      'timezone', 'UTC', 'timezone_source', 'default', 'requested', 0,
      'daily', jsonb_build_object('limit', 0, 'used', 0),
      'monthly', jsonb_build_object('limit', 0, 'used', 0),
      'tiktok', '[]'::jsonb);
  END IF;

  SELECT e.max_posts_per_day, e.max_posts_per_month
    INTO v_daily_limit, v_month_limit
    FROM public.effective_user_quotas(p_user_id) e;

  SELECT uq.max_posts_per_day, uq.max_posts_per_month
    INTO v_ov_day, v_ov_month
    FROM public.user_quotas uq
   WHERE uq.user_id = p_user_id;

  -- The plan that carries the entitlement. The predicate and the tie-breaker
  -- are the ones of effective_user_quotas(), so the name and the limit always
  -- come from the same plan.
  SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
    FROM public.subscription_plans sp
   WHERE sp.id = (
     SELECT us.plan_id FROM public.user_subscriptions us
      WHERE us.user_id = p_user_id AND us.status IN ('active', 'past_due')
      ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
      LIMIT 1);

  IF v_plan_slug IS NULL THEN
    SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
      FROM public.subscription_plans sp
     WHERE sp.slug = 'free'
     LIMIT 1;
  END IF;

  v_has_plan := (v_plan_slug IS NOT NULL);

  -- WHY the three sources and not two: an override is a column of
  -- user_quotas, a plan is a subscription (or the free plan), and a user with
  -- neither falls back to the default limits of effective_user_quotas().
  IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
    v_limit_source := 'override';
  ELSIF v_has_plan THEN
    v_limit_source := 'plan';
  ELSE
    v_limit_source := 'fallback';
  END IF;

  v_is_admin := public.has_role(p_user_id, 'admin'::public.app_role);

  -- WHY both limits must be -1 for the account to be unlimited: one unlimited
  -- scope and one finite scope is a finite account, and the finite scope is
  -- the one that must refuse.
  v_unlimited := ((v_daily_limit = -1 AND v_month_limit = -1) OR v_is_admin);

  -- The timezone. An empty string is a missing value, not a zone, and a zone
  -- the validator rejects is the default, not the profile.
  SELECT preferred_timezone INTO v_raw_tz
    FROM public.profiles WHERE id = p_user_id;
  v_tz := public.post_quota_timezone(p_user_id);
  IF v_raw_tz IS NOT NULL
     AND btrim(v_raw_tz) <> ''
     AND v_tz = btrim(v_raw_tz) THEN
    v_tz_source := 'profile';
  END IF;

  -- The buckets. In creation_date mode the answer is today's: the UTC day and
  -- month of the database and the creation-date counts. In reservation mode
  -- the bucket is the local day and month of the target instant.
  IF v_mode = 'reservation' THEN
    v_day   := (COALESCE(p_at, now()) AT TIME ZONE v_tz)::date;
    v_month := date_trunc('month', COALESCE(p_at, now()) AT TIME ZONE v_tz)::date;
    v_daily_used := public.post_quota_usage(p_user_id, v_day, 'daily', p_exclude_post_id);
    v_month_used := public.post_quota_usage(p_user_id, v_month, 'monthly', p_exclude_post_id);
    v_resets_day := public.post_quota_next_local_midnight(v_tz, v_day);
    -- WHY the last day of the month and not the first of the next one: the
    -- reset is the local midnight that ENDS the month, which is the midnight
    -- after the last day of the month.
    v_resets_month := public.post_quota_next_local_midnight(
      v_tz, (v_month + interval '1 month' - interval '1 day')::date);
  ELSE
    v_day   := date_trunc('day', now())::date;
    v_month := date_trunc('month', now())::date;
    v_daily_used := public.post_quota_usage_creation_date(p_user_id, 'daily');
    v_month_used := public.post_quota_usage_creation_date(p_user_id, 'monthly');
    v_resets_day := (date_trunc('day', now()) + interval '1 day');
    v_resets_month := (date_trunc('month', now()) + interval '1 month');
  END IF;

  v_allowed := true;
  IF NOT v_unlimited THEN
    -- WHY each scope is guarded by its own limit: one unlimited scope and
    -- one finite scope is a finite account, and the finite scope is the one
    -- that must refuse.
    IF v_daily_limit IS NOT NULL AND v_daily_limit <> -1
       AND v_daily_used >= v_daily_limit THEN
      v_allowed := false;
      v_scope := 'daily';
    ELSIF v_month_limit IS NOT NULL AND v_month_limit <> -1
          AND v_month_used >= v_month_limit THEN
      v_allowed := false;
      v_scope := 'monthly';
    END IF;
  END IF;

  -- The TikTok accounts of the caller, with the cap limit and the count on the
  -- target day, so the composer can show the cap before the customer submits.
  v_cap := public.post_tiktok_daily_cap_setting();
  v_cap_limit := COALESCE((v_cap ->> 'limit')::integer, 0);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'account_id', a.id,
           'account_handle', a.platform_username,
           'limit', v_cap_limit,
           'used', public.post_tiktok_daily_usage(
                    p_user_id, a.id, v_day, p_exclude_post_id)
         ) ORDER BY a.id), '[]'::jsonb)
    INTO v_tiktok
    FROM public.social_accounts a
   WHERE a.user_id = p_user_id
     AND a.platform = 'tiktok'
     AND a.is_active;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'mode', v_mode,
    'scope', v_scope,
    'unlimited', v_unlimited,
    'plan_slug', v_plan_slug,
    'plan_name', v_plan_name,
    'limit_source', v_limit_source,
    'timezone', v_tz,
    'timezone_source', v_tz_source,
    'requested', 1,
    'daily', jsonb_build_object(
      'limit', v_daily_limit, 'used', v_daily_used,
      'day', v_day, 'resets_at', v_resets_day),
    'monthly', jsonb_build_object(
      'limit', v_month_limit, 'used', v_month_used,
      'month', to_char(v_month, 'YYYY-MM'), 'resets_at', v_resets_month),
    'tiktok', v_tiktok
  );
END;
$$;

COMMENT ON FUNCTION public.post_quota_check_service(uuid, timestamptz, uuid) IS
  'The post-quota answer for any user, in the mode in force. In creation_date mode it answers with today''s rule.';

ALTER FUNCTION public.post_quota_check_service(uuid, timestamptz, uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_check_service(uuid, timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_check_service(uuid, timestamptz, uuid) TO service_role;

-- The same answer for the caller, and only for the caller.
CREATE OR REPLACE FUNCTION public.post_quota_check_self(
  p_at              timestamptz,
  p_exclude_post_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
BEGIN
  v_uid := auth.uid();

  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'post_quota_check_self: no authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- The excluded post must belong to the caller: a caller cannot exclude
  -- somebody else's post from its own count.
  IF p_exclude_post_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.posts p WHERE p.id = p_exclude_post_id AND p.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'post_quota_check_self: the excluded post belongs to another user'
      USING ERRCODE = '42501';
  END IF;

  RETURN public.post_quota_check_service(v_uid, p_at, p_exclude_post_id);
END;
$$;

COMMENT ON FUNCTION public.post_quota_check_self(timestamptz, uuid) IS
  'The post-quota answer for the caller, about the caller''s own posts.';

ALTER FUNCTION public.post_quota_check_self(timestamptz, uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_check_self(timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_check_self(timestamptz, uuid) TO authenticated;

-- The browser entry point: a thin wrapper over the self check.
CREATE OR REPLACE FUNCTION public.post_quota_status(
  p_publish_at      timestamptz DEFAULT NULL,
  p_exclude_post_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN public.post_quota_check_self(p_publish_at, p_exclude_post_id);
END;
$$;

COMMENT ON FUNCTION public.post_quota_status(timestamptz, uuid) IS
  'The quota status of the caller for a target instant. Display only: the write decides.';

ALTER FUNCTION public.post_quota_status(timestamptz, uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_quota_status(timestamptz, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_quota_status(timestamptz, uuid) TO authenticated;

-- The admin read of §4.11.
CREATE OR REPLACE FUNCTION public.admin_post_quota_usage(p_user_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin'::public.app_role) THEN
    RAISE EXCEPTION 'admin_post_quota_usage: admin role required'
      USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'user_id', u.uid,
           'daily', jsonb_build_object(
             'used', public.post_quota_usage(
               u.uid, (now() AT TIME ZONE public.post_quota_timezone(u.uid))::date, 'daily')),
           'monthly', jsonb_build_object(
             'used', public.post_quota_usage(
               u.uid, date_trunc('month', now() AT TIME ZONE public.post_quota_timezone(u.uid))::date, 'monthly'))
         ) ORDER BY u.uid), '[]'::jsonb)
    INTO v_result
    FROM unnest(COALESCE(p_user_ids, ARRAY[]::uuid[])) AS u(uid);

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.admin_post_quota_usage(uuid[]) IS
  'The live quota usage of the listed users, for the admin screens. Admin only.';

ALTER FUNCTION public.admin_post_quota_usage(uuid[]) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.admin_post_quota_usage(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_post_quota_usage(uuid[]) TO authenticated;

-- ============================================================================
-- 7. The trigger functions
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 7.1 posts_guard_public_write() -- SECURITY INVOKER (§4.4 a)
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER on purpose: current_user is then the role that issued the
-- statement, which is the only way to tell a browser write from a server
-- write. It pins, it does not refuse: the refusals of §4.4 b belong to the
-- public guard and are switched on in PR 3a.
--
-- What it pins:
--   * retry_request_at -- NULL on insert, the old value on update. A browser
--     can neither create nor alter nor remove a retry marker, in either mode.
--   * metadata -> 'retry_request' -- removed on insert, the old value on
--     update. A non-object document cannot carry the key, so the whole old
--     document is restored when the new one is not an object
--     (Appendix A r4805463416): a queued retry must not lose the account and
--     platform payload the publisher needs.
--   * tiktok_reserved_account_ids -- NULL on insert, the old value on update,
--     so a browser can never produce the NULL -> value transition that the
--     settlement exception of §4.4 a depends on (Appendix A r4805463405).
--   * created_at -- an insert always gets one, so the NOT VALID check of §3
--     is satisfied by the trigger and not only by the column default. An
--     update keeps the old creation date once the public guard is on, which is
--     a refusal of the guard-on state, not a pin of the always-on state.
--   * reservation_at and reservation_rule_version -- NULL on insert, the old
--     value on update. The day of a row and the version of the rule that gave
--     it are the server's own, so a browser can neither move a row to another
--     day nor mark a row as a row the backfill never reached.
--
-- What it refuses (public guard on):
--   * publish_requested_at on a review row -- on insert and on update. The
--     instant of a review request belongs to the review flow, and a forged
--     request is a request the publisher never consented to.
--
-- The compute trigger overwrites reservation_at, tiktok_reserved_account_ids
-- and reservation_rule_version for every role; the pins above keep the value
-- the browser sent from ever reaching it.
CREATE OR REPLACE FUNCTION public.posts_guard_public_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_public boolean;
  v_guard  boolean;
  v_old_marker jsonb;
  v_queued_before boolean;
BEGIN
  v_public := current_user IN ('authenticated', 'anon');

  IF TG_OP = 'INSERT' THEN
    -- The creation date. With the guard on, a browser write may not choose it:
    -- a past date would move the row into an older creation-date bucket and
    -- a future date would push it past the check of §3. With the guard off,
    -- the write keeps its old meaning and only a missing date is filled.
    IF v_public AND public.post_public_guard_enabled() THEN
      NEW.created_at := now();

      -- The status of a new row may only be pending or scheduled, and a
      -- missing status is not an allowed status: the row would be invisible
      -- to every rule that reads it.
      IF NEW.status IS NULL OR NEW.status NOT IN ('pending', 'scheduled') THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: A new post may only be created as pending or scheduled.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;

      -- A review row is created by the review flow, and the instant of its
      -- request is the flow's own. A browser may not name it: a forged request
      -- is a request that the publisher never consented to.
      IF NEW.source IS NOT DISTINCT FROM 'tiktok_review'
         AND NEW.publish_requested_at IS NOT NULL THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: A review post cannot carry a publish request.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;
    ELSE
      NEW.created_at := COALESCE(NEW.created_at, now());
    END IF;

    IF v_public THEN
      NEW.retry_request_at := NULL;
      IF jsonb_typeof(NEW.metadata) = 'object' THEN
        NEW.metadata := NEW.metadata - 'retry_request';
      END IF;
      NEW.tiktok_reserved_account_ids := NULL;

      -- The reservation of a row the browser creates is the server's own: the
      -- browser never names a day, a rule version or a target account. The
      -- compute trigger fills all three.
      NEW.reservation_at := NULL;
      NEW.reservation_rule_version := NULL;
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE.
  v_guard := public.post_public_guard_enabled();

  -- The queued-retry test of the OLD row: a queued retry is a row whose
  -- attempt identity equals its request. The helper is the one that owns the
  -- rule, so a malformed legacy marker reads as "no marker" instead of
  -- aborting the write.
  v_queued_before := public.publish_request_is_retry(OLD);

  IF v_guard THEN
    -- The refusals of §4.4 b, for every role: while the row is a queued
    -- retry, its time, its request, its platforms and its selection are
    -- frozen. The publisher's claim changes only the status and the
    -- processing stamp, and the scheduler's failure mark changes only the
    -- status, so neither is affected.
    IF v_queued_before
       AND (NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
            OR NEW.publish_requested_at IS DISTINCT FROM OLD.publish_requested_at
            OR NEW.platforms IS DISTINCT FROM OLD.platforms
            OR NEW.metadata -> 'selected_account_ids'
               IS DISTINCT FROM OLD.metadata -> 'selected_account_ids') THEN
      RAISE EXCEPTION 'POST_RETRY_PENDING: This post is queued for a retry and its time, its request, its platforms and its selection cannot change until the retry is claimed and settled.'
        USING ERRCODE = '23514', DETAIL = 'POST_RETRY_PENDING';
    END IF;

    IF v_public THEN
      -- The creation date and the owner keep their old values.
      IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: The creation date of a post cannot be changed.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;

      IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: The owner of a post cannot be changed.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;

      -- The status may change only between pending and scheduled, and only
      -- while the row is itself pending or scheduled. A missing status is not
      -- an allowed status on either side: the row would be invisible to every
      -- rule that reads it.
      IF NEW.status IS DISTINCT FROM OLD.status
         AND (OLD.status IS NULL
              OR OLD.status NOT IN ('pending', 'scheduled')
              OR NEW.status IS NULL
              OR NEW.status NOT IN ('pending', 'scheduled')) THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: The status of a post may only change between pending and scheduled.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;

      -- The time, the request, the platforms and the selection may change
      -- only while the row is pending or scheduled.
      IF (OLD.status IS NULL OR OLD.status NOT IN ('pending', 'scheduled'))
         AND (NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
              OR NEW.publish_requested_at IS DISTINCT FROM OLD.publish_requested_at
              OR NEW.platforms IS DISTINCT FROM OLD.platforms
              OR NEW.metadata -> 'selected_account_ids'
                 IS DISTINCT FROM OLD.metadata -> 'selected_account_ids') THEN
        RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: This post is being published and cannot be changed.'
          USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
      END IF;
    END IF;
  END IF;

  IF v_guard THEN
    -- The guard-on state pins the creation date and the owner.
    NEW.created_at := OLD.created_at;
    IF v_public THEN
      NEW.user_id := OLD.user_id;
    END IF;
  END IF;

  IF v_public THEN
    NEW.retry_request_at := OLD.retry_request_at;
    NEW.tiktok_reserved_account_ids := OLD.tiktok_reserved_account_ids;

    -- The reservation of a row is the server's own: the browser never names a
    -- day and never names a rule version, so both stay as the server left
    -- them. The compute trigger keeps them in step with the rule of §4.2.
    NEW.reservation_at := OLD.reservation_at;
    NEW.reservation_rule_version := OLD.reservation_rule_version;

    -- The request of a review row belongs to the review flow: the browser may
    -- neither name it nor move it. A forged request is a request that the
    -- publisher never consented to.
    --
    -- WHY the guard is part of the condition: the refusals of §4.4 b are the
    -- refusals of the guard, and the guard is the switch of §4.10. The INSERT
    -- branch above refuses the same write under the same switch, so an UPDATE
    -- now matches an INSERT: with the guard off the write is accepted, exactly
    -- like every other refusal of the section.
    IF v_guard
       AND OLD.source IS NOT DISTINCT FROM 'tiktok_review'
       AND NEW.publish_requested_at IS DISTINCT FROM OLD.publish_requested_at THEN
      RAISE EXCEPTION 'POST_TRANSITION_NOT_ALLOWED: The publish request of a review post cannot be changed.'
        USING ERRCODE = '42501', DETAIL = 'POST_TRANSITION_NOT_ALLOWED';
    END IF;

    v_old_marker := CASE WHEN jsonb_typeof(OLD.metadata) = 'object'
                         THEN OLD.metadata -> 'retry_request'
                         ELSE NULL END;

    IF v_old_marker IS NOT NULL THEN
      IF jsonb_typeof(NEW.metadata) = 'object' THEN
        -- Restore the old marker, whatever the client wrote.
        NEW.metadata := (NEW.metadata - 'retry_request')
                        || jsonb_build_object('retry_request', v_old_marker);
      ELSE
        -- A document that is not an object cannot carry the key without
        -- changing its type: the whole old document is restored, so a queued
        -- retry keeps the payload the publisher needs.
        NEW.metadata := OLD.metadata;
      END IF;
    ELSIF jsonb_typeof(NEW.metadata) = 'object' THEN
      -- No old marker: a forged one is dropped.
      NEW.metadata := NEW.metadata - 'retry_request';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.posts_guard_public_write() IS
  'Trigger fn: pins the server-owned fields against a browser write. SECURITY INVOKER, so current_user is the role that issued the statement.';

ALTER FUNCTION public.posts_guard_public_write() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.posts_guard_public_write() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7.2 posts_compute_reservation() -- the reservation instant (§4.2)
-- ---------------------------------------------------------------------------
-- BEFORE INSERT OR UPDATE FOR EACH ROW, no column list, so a value sent by a
-- client is always overwritten. It takes no lock and counts nothing.
--
-- The rule, first match wins. It is the same for INSERT and UPDATE, for every
-- role, and in both rollout modes: only the refusals are switched (§4.10).
--
-- A row whose OLD reservation_rule_version is NULL AND that is being UPDATED
-- has never been computed: it is classified with the backfill classification of
-- §4.7, so the trigger and the backfill give the same answer. A brand new
-- INSERT uses the table of §4.2, because a new row is not a legacy row.
CREATE OR REPLACE FUNCTION public.posts_compute_reservation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_res        timestamptz;
  v_retry      timestamptz;
  v_targets    uuid[];
  v_legacy     record;
  v_active_request boolean;
  v_queued_retry   boolean;
  v_old_terminal   boolean;
  v_legacy_row     boolean;
  v_recompute_targets boolean;
  v_written_settlement boolean;
  v_old_targets uuid[];
BEGIN
  -- -----------------------------------------------------------------------
  -- The queued-retry test. A queued retry is an active request whose
  -- retry_request_at equals publish_requested_at. The column is authoritative
  -- (Appendix A r4805463447): nothing reads metadata.retry_request to decide
  -- trust any more.
  --
  -- The OLD row decides whether the row has ever been computed: the rule
  -- version of the row BEFORE this statement is the record of it. The NEW
  -- value is not, because a server write may name anything and the browser
  -- may not name it at all (the guard pins it).
  -- -----------------------------------------------------------------------
  IF TG_OP = 'UPDATE' THEN
    v_legacy_row := (OLD.reservation_rule_version IS NULL);
  ELSE
    v_legacy_row := false;
  END IF;

  v_active_request := NEW.status IN ('pending', 'scheduled')
                      AND NEW.publish_requested_at IS NOT NULL;

  v_queued_retry := v_active_request
                    AND NEW.retry_request_at IS NOT NULL
                    AND NEW.retry_request_at = NEW.publish_requested_at;

  v_old_terminal := (TG_OP = 'UPDATE' AND OLD.status IN ('failed', 'completed'));

  -- -----------------------------------------------------------------------
  -- The past-move refusal of §4.4 b, for every role: an existing pending or
  -- scheduled row cannot be moved to an instant more than five minutes in the
  -- past. With the guard off the move is accepted and reserves the
  -- acceptance time.
  -- -----------------------------------------------------------------------
  IF TG_OP = 'UPDATE'
     AND public.post_public_guard_enabled()
     AND NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     AND NEW.scheduled_at IS NOT NULL
     AND NEW.scheduled_at < now() - interval '5 minutes'
     AND OLD.status IN ('pending', 'scheduled')
     AND NEW.status IN ('pending', 'scheduled') THEN
    RAISE EXCEPTION 'POST_SCHEDULE_IN_PAST: A post cannot be moved to a time in the past.'
      USING ERRCODE = '23514', DETAIL = 'POST_SCHEDULE_IN_PAST';
  END IF;

  -- -----------------------------------------------------------------------
  -- The targets the row carried BEFORE this statement. They are the floor of
  -- every rule below: a row that already names its TikTok destinations keeps
  -- them, whatever the statement wrote. Only the canonical recomputation of
  -- §4.8 and the settlement exception of §4.4 a may change them.
  -- -----------------------------------------------------------------------
  IF TG_OP = 'UPDATE' THEN
    v_old_targets := OLD.tiktok_reserved_account_ids;
  ELSE
    v_old_targets := ARRAY[]::uuid[];
  END IF;

  -- -----------------------------------------------------------------------
  -- The reservation.
  -- -----------------------------------------------------------------------
  IF v_legacy_row THEN
    -- A row that has never been computed: the backfill classification.
    --
    -- WHY the OLD row is classified in one case and the NEW row in the other:
    -- a trusted server retry stamps the attempt identity on a row the backfill
    -- has not reached yet. The evidence of such a row (the failed
    -- platform_posts rows) is deleted by request_post_retry BEFORE it stamps
    -- the row, so classifying the NEW row would read a row without its
    -- evidence: the attempt identity would be wiped, the original day would be
    -- lost and the recovered TikTok accounts would be gone. The OLD row still
    -- carries the evidence, so it is the OLD row that is classified.
    --
    -- The condition is v_queued_retry AND a changed attempt identity. The
    -- browser cannot reach it: posts_guard_public_write pins the attempt
    -- identity of a public write, so a browser may never change it.
    IF v_queued_retry AND NEW.retry_request_at IS DISTINCT FROM OLD.retry_request_at THEN
      SELECT * INTO v_legacy
        FROM public.post_legacy_reservation(OLD);
      v_res := COALESCE(OLD.scheduled_at, v_legacy.out_created_at);
      v_retry := NEW.retry_request_at;
      v_targets := v_legacy.out_tiktok_account_ids;
    ELSIF OLD.status IN ('pending', 'scheduled')
          AND NEW.status = 'processing'
          AND NEW.publish_requested_at IS NOT DISTINCT FROM OLD.publish_requested_at THEN
      -- An unclassified open post claimed directly into `processing` (before
      -- the backfill completes) has not written any platform_posts rows yet.
      -- Classify OLD so post_legacy_reservation reads its open status and
      -- recovers its TikTok targets via post_tiktok_targets() alongside its
      -- original reservation instant.
      SELECT * INTO v_legacy
        FROM public.post_legacy_reservation(OLD);
      v_res := v_legacy.out_reservation_at;
      v_retry := v_legacy.out_retry_request_at;
      v_targets := v_legacy.out_tiktok_account_ids;
    ELSE
      SELECT * INTO v_legacy
        FROM public.post_legacy_reservation(NEW);
      v_res := v_legacy.out_reservation_at;
      v_retry := v_legacy.out_retry_request_at;
      v_targets := v_legacy.out_tiktok_account_ids;
    END IF;
    -- A row that predates the creation-date check gets its date here, before
    -- the check is evaluated: the check runs after the BEFORE row triggers.
    IF NEW.created_at IS NULL THEN
      NEW.created_at := v_legacy.out_created_at;
    END IF;
  ELSIF NEW.status IN ('processing', 'completed', 'failed')
        OR v_queued_retry
        OR v_old_terminal THEN
    -- Rule 1: unchanged. A retry goes back to the day the post was reserved
    -- for, and a row being published never moves.
    --
    -- The day of the row BEFORE this statement is the day it keeps. A settled
    -- row, a row being published and a queued retry are all frozen, and the
    -- repair path of §4.7 never writes a settled row, so the day of a settled
    -- row can only be moved by a write that names it -- which no role has a
    -- reason to do.
    IF TG_OP = 'UPDATE' THEN
      v_res := OLD.reservation_at;
    ELSE
      v_res := NEW.reservation_at;
    END IF;
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  ELSIF v_active_request THEN
    -- Rule 2: the request wins over a future schedule, on INSERT as well.
    v_res := NEW.publish_requested_at;
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  ELSIF NEW.scheduled_at IS NOT NULL AND NEW.scheduled_at > now() THEN
    -- Rule 3: the scheduled day.
    v_res := NEW.scheduled_at;
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  ELSIF TG_OP = 'INSERT' THEN
    -- Rule 4 (an insert) and rule 6 (no schedule): due now.
    v_res := now();
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  ELSIF NEW.scheduled_at IS NOT NULL THEN
    IF NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
       OR NEW.publish_requested_at IS DISTINCT FROM OLD.publish_requested_at THEN
      -- Rule 4: the schedule changed or the request was cleared: due now.
      v_res := now();
    ELSE
      -- Rule 5: nothing relevant changed.
      v_res := NEW.reservation_at;
    END IF;
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  ELSE
    IF OLD.scheduled_at IS NOT NULL
       OR NEW.publish_requested_at IS DISTINCT FROM OLD.publish_requested_at THEN
      -- Rule 7: the schedule or the request was cleared: the row is parked
      -- and releases its slot.
      v_res := NULL;
    ELSE
      -- Rule 8.
      v_res := NEW.reservation_at;
    END IF;
    v_retry := NEW.retry_request_at;
    v_targets := v_old_targets;
  END IF;

  -- The compute trigger clears the retry marker when the row settles again.
  IF NEW.status IN ('completed', 'failed') THEN
    v_retry := NULL;
  END IF;

  -- -----------------------------------------------------------------------
  -- The TikTok targets (§4.8). They are recomputed on insert, and on an
  -- update only when the old and the new status are pending or scheduled, the
  -- row is not a queued retry, and the platforms, the selection or the targets
  -- really changed -- or a parked row gains a reservation. In every other case
  -- they keep the value they had BEFORE this statement, so they are frozen
  -- while the row is processing, completed or failed, and for the whole life
  -- of a queued retry, and no role can overwrite a proven set of targets.
  --
  -- A legacy row keeps the targets the backfill classification recovered.
  -- -----------------------------------------------------------------------
  v_recompute_targets := false;

  IF NOT v_legacy_row THEN
    IF TG_OP = 'INSERT' THEN
      v_recompute_targets := true;
    ELSIF OLD.status IN ('pending', 'scheduled')
          AND NEW.status IN ('pending', 'scheduled')
          AND NOT v_queued_retry
          AND (NEW.platforms IS DISTINCT FROM OLD.platforms
               OR NEW.metadata -> 'selected_account_ids'
                  IS DISTINCT FROM OLD.metadata -> 'selected_account_ids'
               OR NEW.tiktok_reserved_account_ids
                  IS DISTINCT FROM OLD.tiktok_reserved_account_ids) THEN
      v_recompute_targets := true;
    ELSIF OLD.status IN ('pending', 'scheduled')
          AND NEW.status IN ('pending', 'scheduled')
          AND NOT v_queued_retry
          AND OLD.reservation_at IS NULL
          AND v_res IS NOT NULL THEN
      -- A parked row gains a reservation.
      v_recompute_targets := true;
    END IF;
  END IF;

  IF v_recompute_targets THEN
    v_targets := public.post_tiktok_targets(NEW.user_id, NEW.platforms, NEW.metadata);
  END IF;

  -- -----------------------------------------------------------------------
  -- The settlement exception of §4.4 a: a role other than authenticated and
  -- anon may change tiktok_reserved_account_ids from NULL to a value on a
  -- row that is not pending or scheduled -- or that is a queued retry
  -- (Appendix A r4805463512: the queued retries in the enabling inventory
  -- must be settleable, or the cutover can never clear it).
  --
  -- A browser can never produce this transition: the guard pins the column
  -- for a public write (Appendix A r4805463405).
  -- -----------------------------------------------------------------------
  v_written_settlement :=
      (TG_OP = 'UPDATE'
       AND OLD.tiktok_reserved_account_ids IS NULL
       AND NEW.tiktok_reserved_account_ids IS NOT NULL);

  IF v_written_settlement THEN
    IF NEW.status NOT IN ('pending', 'scheduled')
       OR (NEW.retry_request_at IS NOT NULL
           AND NEW.retry_request_at = NEW.publish_requested_at) THEN
      v_targets := NEW.tiktok_reserved_account_ids;
    END IF;
  END IF;

  NEW.reservation_at := v_res;
  NEW.retry_request_at := v_retry;
  NEW.tiktok_reserved_account_ids := v_targets;
  NEW.reservation_rule_version := 2;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.posts_compute_reservation() IS
  'Trigger fn: computes the server-owned reservation instant, retry marker and TikTok targets of a post row.';

ALTER FUNCTION public.posts_compute_reservation() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.posts_compute_reservation() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7.3 posts_admit_reservations() -- the admission (§4.5)
-- ---------------------------------------------------------------------------
-- AFTER ... FOR EACH STATEMENT, with transition tables. Two triggers call it:
-- one for INSERT (NEW TABLE), one for UPDATE (OLD TABLE, NEW TABLE). It is
-- VOLATILE and SECURITY DEFINER.
--
-- The net change per bucket decides what is checked: a release, a same-bucket
-- edit and an exempt retry never touch user_quotas. A retry that leaves a
-- terminal status is exempt because the STATUS TRANSITION is the trusted
-- discriminator (Appendix A r4805463435): no marker is read, so a browser
-- cannot forge one.
CREATE OR REPLACE FUNCTION public.posts_admit_reservations()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_mode text;
  v_user record;
  v_tz   text;
  v_net  integer;
  v_used integer;
  v_used_before integer;
  v_day  date;
  v_today date;
  v_month date;
  v_daily_limit integer;
  v_month_limit integer;
  v_is_admin boolean;
  v_cap_enabled boolean;
  v_cap_limit integer;
  v_limit_source text;
  v_plan_slug text;
  v_plan_name text;
  v_ov_day integer;
  v_ov_month integer;
  v_raw_tz text;
  v_tz_source text;
  v_account uuid;
  v_handle text;
  -- The BEFORE side of the statement. It is carried as JSON so that the rest of
  -- the function reads one shape in both cases and never names a transition
  -- table that the trigger it runs under does not have.
  v_old jsonb := '[]'::jsonb;
  -- The buckets the statement touched, per user. A statement may touch more
  -- than one day, one month and one TikTok account, so the check is done for
  -- every bucket it touched, not only for today.
  v_days date[];
  v_day_deltas integer[];
  v_months date[];
  v_month_deltas integer[];
  v_accounts uuid[];
  v_account_days date[];
  v_account_deltas integer[];
  v_i integer;
  -- The index of the sibling lookup, and the net of the day and of the month
  -- a scope reads for its sibling count.
  v_j integer;
  v_day_delta integer;
  v_month_delta integer;
  -- Whether a bucket of this statement holds more than it held before it.
  v_touch boolean;
BEGIN
  v_mode := public.post_quota_mode();

  -- Deployed inert: the legacy insert trigger keeps enforcing today's rule.
  IF v_mode <> 'reservation' THEN
    RETURN NULL;
  END IF;

  v_cap_enabled := COALESCE((public.post_tiktok_daily_cap_setting() ->> 'enabled')::boolean, false);
  v_cap_limit := COALESCE((public.post_tiktok_daily_cap_setting() ->> 'limit')::integer, 10);

  -- -----------------------------------------------------------------------
  -- The net change per bucket, per user.
  --
  -- A row that leaves a terminal status is treated as having counted before
  -- (section 4.3, decision 6): it re-occupies its stored reservation and is
  -- not checked again.
  --
  -- The delta is computed over EVERY bucket the statement touched, not only
  -- over today: a bulk reschedule that moves ten posts onto one future day
  -- must be checked against that day, and a move from one month to another
  -- must be checked against the new month.
  --
  -- The INSERT trigger has no OLD table, so the two sides are counted in two
  -- branches. Postgres plans a PL/pgSQL statement the first time it runs, so
  -- the branch that names a transition table is only planned by the trigger
  -- that has it.
  -- -----------------------------------------------------------------------
  -- The BEFORE side. The INSERT trigger has no OLD table, so this statement is
  -- only ever planned and run by the UPDATE trigger; for an INSERT the side is
  -- empty and every row of the statement counts as an addition.
  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(jsonb_agg(to_jsonb(o)), '[]'::jsonb) INTO v_old
      FROM old_rows o;
  END IF;

  FOR v_user IN
    SELECT DISTINCT u.user_id
      FROM (
        SELECT n.user_id FROM new_rows n
        UNION
        SELECT o.user_id FROM jsonb_to_recordset(v_old) AS o(user_id uuid)
      ) u
     WHERE u.user_id IS NOT NULL
     ORDER BY u.user_id
  LOOP
    v_tz := public.post_quota_timezone(v_user.user_id);

    -- The daily buckets: every distinct local day this statement touched.
    --
    -- Every delta is kept, a net of zero and a net below zero included: the
    -- sibling scopes of §4.9 read the net of a day and of a month to report
    -- the count that was reserved BEFORE this statement. The buckets whose net
    -- is not an increase are skipped by the checks below.
    SELECT array_agg(d.day ORDER BY d.day),
           array_agg(d.delta ORDER BY d.day)
      INTO v_days, v_day_deltas
      FROM (
        SELECT b.day, SUM(b.delta)::integer AS delta
          FROM (
            -- The rows of this user that count on a local day, after the
            -- statement.
            SELECT (n.reservation_at AT TIME ZONE v_tz)::date AS day, 1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            -- The rows of this user that counted on a local day before the
            -- statement. A prior row that was 'failed' never counted, and a
            -- row the backfill has not reached yet (its rule version is still
            -- NULL) never counted either, so neither is subtracted here: the
            -- exemptions below put the row back on the BEFORE side of the
            -- bucket it occupies.
            SELECT (o.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            -- The exemptions. A row that leaves a terminal status, or a row
            -- the backfill has not reached yet, counts as having occupied the
            -- bucket it now occupies before the statement, so its net is
            -- zero and it is never checked.
            SELECT (n.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, status text, reservation_rule_version smallint)
                  WHERE o2.id = n.id
                    AND (o2.status = 'failed'
                         OR o2.reservation_rule_version IS NULL))
          ) b
         GROUP BY b.day
      ) d;

    -- The monthly buckets: every distinct local month this statement
    -- touched. The month is the naive local calendar month, the same value
    -- the counting function of §4.6 compares. Every delta is kept, for the
    -- same reason as the daily buckets above.
    SELECT array_agg(d.mon ORDER BY d.mon),
           array_agg(d.delta ORDER BY d.mon)
      INTO v_months, v_month_deltas
      FROM (
        SELECT b.mon, SUM(b.delta)::integer AS delta
          FROM (
            SELECT date_trunc('month', n.reservation_at AT TIME ZONE v_tz)::date AS mon, 1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            SELECT date_trunc('month', o.reservation_at AT TIME ZONE v_tz)::date AS mon, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            SELECT date_trunc('month', n.reservation_at AT TIME ZONE v_tz)::date AS mon, -1 AS delta
              FROM new_rows n
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, status text, reservation_rule_version smallint)
                  WHERE o2.id = n.id
                    AND (o2.status = 'failed'
                         OR o2.reservation_rule_version IS NULL))
          ) b
         GROUP BY b.mon
      ) d;

    -- The TikTok buckets: every distinct (account, local day) this statement
    -- touched. A row counts for every account it reserves, so a row with two
    -- reserved accounts counts twice, once for each.
    SELECT array_agg(d.acct ORDER BY d.acct, d.day),
           array_agg(d.day ORDER BY d.acct, d.day),
           array_agg(d.delta ORDER BY d.acct, d.day)
      INTO v_accounts, v_account_days, v_account_deltas
      FROM (
        SELECT b.acct, b.day, SUM(b.delta)::integer AS delta
          FROM (
            SELECT a.acct, (n.reservation_at AT TIME ZONE v_tz)::date AS day, 1 AS delta
              FROM new_rows n
              CROSS JOIN LATERAL unnest(COALESCE(n.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
            UNION ALL
            SELECT a.acct, (o.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM jsonb_to_recordset(v_old)
                AS o(id uuid, user_id uuid, reservation_at timestamptz,
                     status text, reservation_rule_version smallint,
                     tiktok_reserved_account_ids uuid[])
              CROSS JOIN LATERAL unnest(COALESCE(o.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE o.user_id = v_user.user_id
               AND o.reservation_at IS NOT NULL
               AND o.status IS DISTINCT FROM 'failed'
               AND o.reservation_rule_version IS NOT NULL
            UNION ALL
            -- The exemptions of §4.8, on the TikTok scope. A retry that
            -- leaves a terminal status re-occupies its ORIGINAL accounts, so
            -- only the accounts it reserved before are exempted: a new
            -- destination of a retry is a real addition and is checked.
            --
            -- An unproven settlement (the targets of the row were NULL and
            -- are written by the server) is a bookkeeping write, not a new
            -- reservation, so it adds nothing.
            SELECT a.acct, (n.reservation_at AT TIME ZONE v_tz)::date AS day, -1 AS delta
              FROM new_rows n
              CROSS JOIN LATERAL unnest(COALESCE(n.tiktok_reserved_account_ids, ARRAY[]::uuid[])) AS a(acct)
             WHERE n.user_id = v_user.user_id
               AND n.reservation_at IS NOT NULL
               AND n.status IS DISTINCT FROM 'failed'
               AND EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(v_old)
                   AS o2(id uuid, status text, reservation_rule_version smallint,
                         tiktok_reserved_account_ids uuid[])
                  WHERE o2.id = n.id
                    AND (
                      -- A retry that leaves a terminal status: only the
                      -- accounts it reserved before are exempted.
                      (o2.status = 'failed'
                       AND a.acct = ANY (COALESCE(o2.tiktok_reserved_account_ids, ARRAY[]::uuid[])))
                      -- An unproven settlement: the targets are written by the
                      -- server on a row that is not pending or scheduled, or
                      -- on a queued retry.
                      OR (o2.tiktok_reserved_account_ids IS NULL
                          AND n.tiktok_reserved_account_ids IS NOT NULL
                          AND (n.status IS NULL
                               OR n.status NOT IN ('pending', 'scheduled')
                               OR public.publish_request_is_retry(n)))
                      -- A row the backfill has not reached yet never counted
                      -- for any account, so it is put back on the BEFORE side
                      -- of every account it names, exactly as the daily and
                      -- the monthly scopes do.
                      OR o2.reservation_rule_version IS NULL
                    ))
          ) b
         GROUP BY b.acct, b.day
      ) d
     WHERE d.delta > 0;

    -- -----------------------------------------------------------------------
    -- The limits of this user. An admin and an unlimited scope skip the
    -- PLAN scopes only: the TikTok cap is enforced for every plan and for
    -- every admin (decision 10).
    -- -----------------------------------------------------------------------
    SELECT e.max_posts_per_day, e.max_posts_per_month
      INTO v_daily_limit, v_month_limit
      FROM public.effective_user_quotas(v_user.user_id) e;

    v_is_admin := public.has_role(v_user.user_id, 'admin'::public.app_role);

    -- -----------------------------------------------------------------------
    -- The lock, in user order, and the count in a statement of its own.
    --
    -- Under READ COMMITTED each statement of a VOLATILE function takes a new
    -- snapshot, so the count sees a row a competing transaction committed
    -- while this one waited for the lock. The count includes this statement's
    -- own rows, so the rule is: refuse when a bucket with a net increase now
    -- holds more than its limit.
    --
    -- Only a bucket with a net INCREASE is checked, locked and written. The
    -- buckets keep every delta the statement produced, so a release, a
    -- same-bucket edit and an exempt retry -- which change no bucket -- never
    -- take the lock and never touch user_quotas.
    -- -----------------------------------------------------------------------
    v_touch := false;

    FOR v_i IN 1..coalesce(array_length(v_day_deltas, 1), 0) LOOP
      IF v_day_deltas[v_i] > 0 THEN
        v_touch := true;
        EXIT;
      END IF;
    END LOOP;

    IF NOT v_touch THEN
      FOR v_i IN 1..coalesce(array_length(v_month_deltas, 1), 0) LOOP
        IF v_month_deltas[v_i] > 0 THEN
          v_touch := true;
          EXIT;
        END IF;
      END LOOP;
    END IF;

    IF NOT v_touch AND v_cap_enabled AND v_accounts IS NOT NULL THEN
      v_touch := true;
    END IF;

    IF v_touch THEN
      INSERT INTO public.user_quotas (user_id) VALUES (v_user.user_id)
      ON CONFLICT (user_id) DO NOTHING;
      PERFORM 1 FROM public.user_quotas WHERE user_id = v_user.user_id FOR UPDATE;

      -- The plan name and the source of the limit, for the message.
      SELECT uq.max_posts_per_day, uq.max_posts_per_month
        INTO v_ov_day, v_ov_month
        FROM public.user_quotas uq
       WHERE uq.user_id = v_user.user_id;

      SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
        FROM public.subscription_plans sp
       WHERE sp.id = (
         SELECT us.plan_id FROM public.user_subscriptions us
          WHERE us.user_id = v_user.user_id AND us.status IN ('active', 'past_due')
          ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
          LIMIT 1);

      IF v_plan_slug IS NULL THEN
        SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
          FROM public.subscription_plans sp
         WHERE sp.slug = 'free'
         LIMIT 1;
      END IF;

      IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
        v_limit_source := 'override';
      ELSIF v_plan_slug IS NOT NULL THEN
        v_limit_source := 'plan';
      ELSE
        v_limit_source := 'fallback';
      END IF;

      SELECT preferred_timezone INTO v_raw_tz
        FROM public.profiles WHERE id = v_user.user_id;
      IF v_raw_tz IS NOT NULL
         AND btrim(v_raw_tz) <> ''
         AND v_tz = btrim(v_raw_tz) THEN
        v_tz_source := 'profile';
      ELSE
        v_tz_source := 'default';
      END IF;

      -- The local day of this statement, for the scopes the statement did not
      -- touch (the daily scope inside a monthly refusal, for instance).
      v_today := (now() AT TIME ZONE v_tz)::date;

      -- The daily buckets, in day order.
      IF v_days IS NOT NULL AND NOT v_is_admin
         AND v_daily_limit IS NOT NULL AND v_daily_limit <> -1 THEN
        FOR v_i IN 1..coalesce(array_length(v_days, 1), 0) LOOP
          v_day := v_days[v_i];
          v_net := v_day_deltas[v_i];

          -- A bucket that did not grow is not checked.
          IF v_net <= 0 THEN
            CONTINUE;
          END IF;

          -- The net of the month of this day, for the monthly sibling count
          -- of §4.9: the count of the month before this statement.
          v_month_delta := 0;
          FOR v_j IN 1..coalesce(array_length(v_months, 1), 0) LOOP
            IF v_months[v_j] = date_trunc('month', v_day)::date THEN
              v_month_delta := v_month_deltas[v_j];
            END IF;
          END LOOP;

          v_used := public.post_quota_usage(v_user.user_id, v_day, 'daily');
          v_used_before := v_used - v_net;

          IF v_used > v_daily_limit THEN
            RAISE EXCEPTION 'POST_QUOTA_DAILY_EXCEEDED: Daily post limit reached: your % allows % posts per day and % are already reserved for % (%). Choose another day or upgrade your plan.',
              CASE WHEN v_limit_source = 'override' THEN 'account'
                   ELSE COALESCE(v_plan_name, 'current') || ' plan' END,
              v_daily_limit, v_used_before, v_day, v_tz
              USING ERRCODE = '23514',
                    DETAIL = jsonb_build_object(
                      'allowed', false, 'mode', v_mode, 'scope', 'daily',
                      'unlimited', false,
                      'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                      'limit_source', v_limit_source,
                      'timezone', v_tz, 'timezone_source', v_tz_source,
                      'requested', v_net,
                      'daily', jsonb_build_object(
                        'limit', v_daily_limit, 'used', v_used_before,
                        'day', v_day,
                        'resets_at', public.post_quota_next_local_midnight(v_tz, v_day)),
                      'monthly', jsonb_build_object(
                        'limit', v_month_limit,
                        'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'monthly') - v_month_delta),
                        'month', to_char(v_day, 'YYYY-MM'),
                        'resets_at', public.post_quota_next_local_midnight(
                          v_tz, (date_trunc('month', v_day)::date + interval '1 month' - interval '1 day')::date)),
                      'tiktok', '[]'::jsonb);
          END IF;
        END LOOP;
      END IF;

      -- The monthly buckets, in month order.
      IF v_months IS NOT NULL AND NOT v_is_admin
         AND v_month_limit IS NOT NULL AND v_month_limit <> -1 THEN
        FOR v_i IN 1..coalesce(array_length(v_months, 1), 0) LOOP
          v_month := v_months[v_i];
          v_net := v_month_deltas[v_i];

          -- A bucket that did not grow is not checked.
          IF v_net <= 0 THEN
            CONTINUE;
          END IF;

          -- The net of today, for the daily sibling count of §4.9: the count
          -- of today before this statement.
          v_day_delta := 0;
          FOR v_j IN 1..coalesce(array_length(v_days, 1), 0) LOOP
            IF v_days[v_j] = v_today THEN
              v_day_delta := v_day_deltas[v_j];
            END IF;
          END LOOP;

          v_used := public.post_quota_usage(v_user.user_id, v_month, 'monthly');
          v_used_before := v_used - v_net;

          IF v_used > v_month_limit THEN
            RAISE EXCEPTION 'POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit reached: your % allows % posts per month and % are already reserved for % (%). Choose another month or upgrade your plan.',
              CASE WHEN v_limit_source = 'override' THEN 'account'
                   ELSE COALESCE(v_plan_name, 'current') || ' plan' END,
              v_month_limit, v_used_before, to_char(v_month, 'YYYY-MM'), v_tz
              USING ERRCODE = '23514',
                    DETAIL = jsonb_build_object(
                      'allowed', false, 'mode', v_mode, 'scope', 'monthly',
                      'unlimited', false,
                      'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                      'limit_source', v_limit_source,
                      'timezone', v_tz, 'timezone_source', v_tz_source,
                      'requested', v_net,
                      'daily', jsonb_build_object(
                        'limit', v_daily_limit,
                        'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_today, 'daily') - v_day_delta),
                        'day', v_today,
                        'resets_at', public.post_quota_next_local_midnight(v_tz, v_today)),
                      'monthly', jsonb_build_object(
                        'limit', v_month_limit, 'used', v_used_before,
                        'month', to_char(v_month, 'YYYY-MM'),
                        'resets_at', public.post_quota_next_local_midnight(
                          v_tz, (v_month + interval '1 month' - interval '1 day')::date)),
                      'tiktok', '[]'::jsonb);
          END IF;
        END LOOP;
      END IF;

      -- The TikTok buckets, in (day, account) order. The cap is enforced for
      -- every plan and every admin (decision 10).
      IF v_cap_enabled AND v_accounts IS NOT NULL THEN
        FOR v_i IN 1..coalesce(array_length(v_accounts, 1), 0) LOOP
          v_account := v_accounts[v_i];
          v_day := v_account_days[v_i];
          v_net := v_account_deltas[v_i];

          -- A bucket that did not grow is not checked.
          IF v_net <= 0 THEN
            CONTINUE;
          END IF;

          -- The net of this day and of its month, for the daily and the
          -- monthly sibling counts of §4.9: the counts before this statement.
          v_day_delta := 0;
          FOR v_j IN 1..coalesce(array_length(v_days, 1), 0) LOOP
            IF v_days[v_j] = v_day THEN
              v_day_delta := v_day_deltas[v_j];
            END IF;
          END LOOP;

          v_month_delta := 0;
          FOR v_j IN 1..coalesce(array_length(v_months, 1), 0) LOOP
            IF v_months[v_j] = date_trunc('month', v_day)::date THEN
              v_month_delta := v_month_deltas[v_j];
            END IF;
          END LOOP;

          v_used := public.post_tiktok_daily_usage(v_user.user_id, v_account, v_day);
          v_used_before := v_used - v_net;

          IF v_used > v_cap_limit THEN
            SELECT platform_username INTO v_handle
              FROM public.social_accounts WHERE id = v_account;

            RAISE EXCEPTION 'TIKTOK_DAILY_CAP_EXCEEDED: TikTok daily limit reached: @% can take % posts per day and % are already reserved for % (%). Choose another day or another TikTok account.',
              COALESCE(v_handle, 'account'), v_cap_limit, v_used_before, v_day, v_tz
              USING ERRCODE = '23514',
                    DETAIL = jsonb_build_object(
                      'allowed', false, 'mode', v_mode, 'scope', 'tiktok_daily',
                      'unlimited', false,
                      'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
                      'limit_source', v_limit_source,
                      'timezone', v_tz, 'timezone_source', v_tz_source,
                      'requested', v_net,
                      'account_id', v_account,
                      'account_handle', v_handle,
                      'limit', v_cap_limit, 'used', v_used_before,
                      'day', v_day,
                      'resets_at', public.post_quota_next_local_midnight(v_tz, v_day),
                      'daily', jsonb_build_object(
                        'limit', v_daily_limit,
                        'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'daily') - v_day_delta),
                        'day', v_day,
                        'resets_at', public.post_quota_next_local_midnight(v_tz, v_day)),
                      'monthly', jsonb_build_object(
                        'limit', v_month_limit,
                        'used', GREATEST(0, public.post_quota_usage(v_user.user_id, v_day, 'monthly') - v_month_delta),
                        'month', to_char(v_day, 'YYYY-MM'),
                        'resets_at', public.post_quota_next_local_midnight(
                          v_tz, (date_trunc('month', v_day)::date + interval '1 month' - interval '1 day')::date)),
                      'tiktok', jsonb_build_array(jsonb_build_object(
                        'account_id', v_account,
                        'account_handle', v_handle,
                        'limit', v_cap_limit, 'used', v_used_before,
                        'day', v_day)));
          END IF;
        END LOOP;
      END IF;

      -- The lock row is written on every admission that passed a check. Under
      -- REPEATABLE READ or SERIALIZABLE the snapshot cannot be refreshed, so a
      -- transaction that waited on the row fails with a serialization error
      -- instead of admitting on stale data.
      UPDATE public.user_quotas SET updated_at = now() WHERE user_id = v_user.user_id;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.posts_admit_reservations() IS
  'Trigger fn: the statement-level admission check. Refuses a statement that pushes a bucket past its limit.';

ALTER FUNCTION public.posts_admit_reservations() OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.posts_admit_reservations() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7.4 post_admit_retry_targets() -- the new destinations of a retry (§4.8)
-- ---------------------------------------------------------------------------
-- Called by the two retry RPCs under the row lock each already holds, after
-- the targets are known and before anything is written. An original
-- destination (already in tiktok_reserved_account_ids, or already an addition
-- of this post) is exempt; any other TikTok target is a new destination and is
-- counted and locked like an addition.
--
-- An addition whose attempt FAILED is not an original destination: it was
-- released when the post ended failed, so the same account must be checked
-- again (Appendix A r4805463520).
CREATE OR REPLACE FUNCTION public.post_admit_retry_targets(
  p_post_id     uuid,
  p_user_id     uuid,
  p_account_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_tz   text;
  v_day  date;
  v_limit integer;
  v_used  integer;
  v_new   uuid[];
  v_stored uuid[];
  v_acct  uuid;
  v_handle text;
  v_raw_tz text;
  v_tz_source text := 'default';
  v_plan_slug text;
  v_plan_name text;
  v_limit_source text := 'fallback';
  v_ov_day integer;
  v_ov_month integer;
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
   FOR UPDATE;

  -- EVERY REFUSAL IS WRITTEN DOWN (AGENTS.md rule 4): a refusal that returns
  -- without a log row is an afternoon of blind debugging. The row carries the
  -- post, the reason and nothing that could identify a person or a secret.
  --
  -- THE HELPER THAT IS NOT THERE: the four functions of this PR write this
  -- row themselves. One shared writer would be one more object in public, and
  -- the catalog of this PR is proved by the digest of the rollback rehearsal:
  -- one more function would change that digest, and the down script would have
  -- to restore it too. The repetition is the cheaper half of the trade.
  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'post_admit_retry_targets',
      'post',
      'warn',
      'Retry target admission refused: not_found',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  IF p_account_ids IS NULL OR cardinality(p_account_ids) = 0 THEN
    RETURN jsonb_build_object('status', 'accepted');
  END IF;

  -- ---------------------------------------------------------------------------
  -- THE PRE-CLASSIFICATION OF AN UNCLASSIFIED ROW
  --
  -- A row the backfill has not reached yet (reservation_rule_version IS NULL)
  -- has no frozen TikTok targets: the column is NULL, and the evidence that
  -- would prove them (the failed platform_posts rows) is still on the table.
  --
  -- WHY it happens here: the admission below reads the stored targets to tell
  -- an ORIGINAL destination from a NEW one, and request_post_retry deletes the
  -- failed platform_posts rows right after this call. An unclassified row
  -- would therefore be read as "no original destination" and charged as an
  -- addition, and its evidence would be gone before anything could recover it.
  --
  -- The touch is the one of the backfill: the compute trigger classifies the
  -- row from the evidence that is still there, and the row is classified
  -- BEFORE anything is read from it and BEFORE anything is deleted.
  -- ---------------------------------------------------------------------------
  IF v_post.reservation_rule_version IS NULL THEN
    UPDATE public.posts
       SET reservation_rule_version = NULL
     WHERE id = p_post_id
       AND user_id = p_user_id
    RETURNING * INTO v_post;
  END IF;

  v_tz := public.post_quota_timezone(p_user_id);
  v_day := (now() AT TIME ZONE v_tz)::date;
  v_stored := COALESCE(v_post.tiktok_reserved_account_ids, ARRAY[]::uuid[]);

  -- The new destinations: a TikTok target that is not an original one.
  --
  -- WHY an existing addition is NOT automatically exempt: the exemption of
  -- §4.8 covers an addition whose attempt is still live on THIS day. An
  -- addition on a post that has since failed was released with the failed
  -- post, so the account is checked again, and an addition of an earlier day
  -- is not an addition of today.
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[]) INTO v_new
    FROM public.social_accounts a
   WHERE a.id = ANY (p_account_ids)
     AND a.user_id = p_user_id
     AND a.platform = 'tiktok'
     AND NOT (a.id = ANY (v_stored))
     AND NOT (
       v_post.status IS DISTINCT FROM 'failed'
       AND EXISTS (
         SELECT 1 FROM public.post_tiktok_retry_additions x
          WHERE x.post_id = p_post_id AND x.account_id = a.id
            AND (
              (x.reserved_at AT TIME ZONE v_tz)::date = v_day
              OR EXISTS (
                SELECT 1 FROM public.platform_posts pp
                 WHERE pp.post_id = p_post_id
                   AND pp.social_account_id = a.id
                   AND pp.status = 'success'))));

  -- WHY the additions are recorded in BOTH modes: §4.8 line 325 requires the
  -- record in both modes, and the dispatch allowlist of the claim reads it.
  -- The cap is checked only in reservation mode and only when it is on, but
  -- the record is written either way.
  --
  -- WHY the record is written only after the cap has passed: a refused
  -- addition never became a reservation, so writing it would charge the
  -- account for a destination the retry did not get.
  IF public.post_quota_mode() = 'reservation'
     AND cardinality(v_new) > 0
     AND COALESCE((public.post_tiktok_daily_cap_setting() ->> 'enabled')::boolean, false) THEN
    -- The lock: the same order as §4.5, the post row first and then the quota
    -- row of the user.
    INSERT INTO public.user_quotas (user_id) VALUES (p_user_id)
    ON CONFLICT (user_id) DO NOTHING;
    PERFORM 1 FROM public.user_quotas WHERE user_id = p_user_id FOR UPDATE;

    SELECT (public.post_tiktok_daily_cap_setting() ->> 'limit')::integer INTO v_limit;

    -- The source of the limit, for the answer of §4.8.
    SELECT uq.max_posts_per_day, uq.max_posts_per_month
      INTO v_ov_day, v_ov_month
      FROM public.user_quotas uq
     WHERE uq.user_id = p_user_id;

    -- EVERY new destination is checked: the cap is a cap on the account, so a
    -- second full account in the same statement is refused as well.
    FOREACH v_acct IN ARRAY v_new LOOP
      -- The usage is a scalar: the function returns the number, it is not a set
      -- of rows, so it is read into a variable and not counted.
      v_used := public.post_tiktok_daily_usage(p_user_id, v_acct, v_day);

      IF v_used >= v_limit THEN
        SELECT platform_username INTO v_handle
          FROM public.social_accounts WHERE id = v_acct;

        SELECT preferred_timezone INTO v_raw_tz
          FROM public.profiles WHERE id = p_user_id;
        IF v_raw_tz IS NOT NULL AND btrim(v_raw_tz) <> '' AND v_tz = btrim(v_raw_tz) THEN
          v_tz_source := 'profile';
        END IF;

        SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
          FROM public.subscription_plans sp
         WHERE sp.id = (
           SELECT us.plan_id FROM public.user_subscriptions us
            WHERE us.user_id = p_user_id AND us.status IN ('active', 'past_due')
            ORDER BY us.current_period_end DESC NULLS LAST, us.created_at DESC, us.id DESC
            LIMIT 1);

        IF v_plan_slug IS NULL THEN
          SELECT sp.slug, sp.name INTO v_plan_slug, v_plan_name
            FROM public.subscription_plans sp
           WHERE sp.slug = 'free'
           LIMIT 1;
        END IF;

        IF v_ov_day IS NOT NULL OR v_ov_month IS NOT NULL THEN
          v_limit_source := 'override';
        ELSIF v_plan_slug IS NOT NULL THEN
          v_limit_source := 'plan';
        ELSE
          v_limit_source := 'fallback';
        END IF;

        -- The refusal is written down before it is answered: the account that
        -- hit the cap and the day it hit it are what the operator needs.
        INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
        VALUES (
          'post_admit_retry_targets',
          'post',
          'warn',
          'Retry target admission refused: tiktok_daily_cap',
          COALESCE(v_post.user_id, p_user_id),
          jsonb_strip_nulls(jsonb_build_object(
            'post_id', p_post_id,
            'reason', 'tiktok_daily_cap',
            'account_id', v_acct,
            'day', v_day,
            'limit', v_limit,
            'used', v_used
          ))
        );

        RETURN jsonb_build_object(
          'status', 'refused',
          'reason', 'tiktok_daily_cap',
          'quota', jsonb_build_object(
            'allowed', false, 'mode', public.post_quota_mode(), 'scope', 'tiktok_daily',
            'unlimited', false, 'limit_source', v_limit_source,
            'plan_slug', v_plan_slug, 'plan_name', v_plan_name,
            'timezone', v_tz, 'timezone_source', v_tz_source,
            'requested', 1,
            'account_id', v_acct,
            'account_handle', v_handle,
            'limit', v_limit, 'used', v_used,
            'day', v_day,
            'resets_at', public.post_quota_next_local_midnight(v_tz, v_day),
            'tiktok', jsonb_build_array(jsonb_build_object(
              'account_id', v_acct,
              'account_handle', v_handle,
              'limit', v_limit, 'used', v_used, 'day', v_day))));
      END IF;
    END LOOP;

    -- The serialization bump of §4.5: the quota row was read under its lock.
    -- The bump belongs to the lock, so it happens only where the quota row was
    -- really locked: a retry in the inert mode, a retry without a new TikTok
    -- destination and a retry whose destinations are all original ones never
    -- lock the quota row and never write it.
    UPDATE public.user_quotas SET updated_at = now() WHERE user_id = p_user_id;
  END IF;

  -- THE RELEASED ADDITIONS OF A FAILED POST (§4.8).
  --
  -- WHY HERE: after the cap check, so a refused retry changes nothing, and
  -- before the additions below, so the row of a destination that IS being
  -- retried is never deleted and re-inserted with a fresh stamp.
  --
  -- WHAT IT DOES: an addition of a failed post was released with the failed
  -- post. A retry that does not select that destination again must not leave
  -- the addition behind: the row would go on counting the destination against
  -- the daily cap, and the claim would go on allowing it.
  --
  -- WHY THE SUCCESSFUL DESTINATION IS KEPT: a destination that was published,
  -- or whose outcome is uncertain, may already hold a publication. Its
  -- addition is not a reservation any more, it is the evidence of that
  -- publication, and the retry is not allowed to spend the day of that
  -- publication twice.
  IF v_post.status = 'failed' THEN
    DELETE FROM public.post_tiktok_retry_additions a
     WHERE a.post_id = p_post_id
       AND NOT (a.account_id = ANY (COALESCE(v_new, ARRAY[]::uuid[])))
       AND NOT EXISTS (
         SELECT 1 FROM public.platform_posts pp
          WHERE pp.post_id = p_post_id
            AND pp.social_account_id = a.account_id
            AND (pp.status = 'success'
                 OR pp.response_data ->> 'publish_outcome' = 'uncertain')
       );
  END IF;

  IF cardinality(v_new) > 0 THEN
    INSERT INTO public.post_tiktok_retry_additions (post_id, account_id, reserved_at)
    SELECT p_post_id, acct, now()
      FROM unnest(v_new) AS acct
    ON CONFLICT (post_id, account_id) DO UPDATE SET reserved_at = EXCLUDED.reserved_at;
  END IF;

  RETURN jsonb_build_object('status', 'accepted');
END;
$$;

COMMENT ON FUNCTION public.post_admit_retry_targets(uuid, uuid, uuid[]) IS
  'Admits the NEW TikTok destinations of a retry. Original destinations are exempt.';

ALTER FUNCTION public.post_admit_retry_targets(uuid, uuid, uuid[]) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_admit_retry_targets(uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7.5 The distinct repair path (Appendix A r4805463538)
-- ---------------------------------------------------------------------------
-- The enabling audit of §4.10 repairs a suspect reservation with a touch. A
-- touch is not enough on its own: rule 5 of §4.2 preserves an unchanged
-- overdue reservation, so a repaired row would keep the very value the audit
-- wants replaced. This function is that distinct repair path: it recomputes
-- the row as if it were written now.
CREATE OR REPLACE FUNCTION public.post_repair_reservation(p_post_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_res  timestamptz;
  v_targets uuid[];
  v_skip_reason text;
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id
   FOR UPDATE;

  -- EVERY REFUSAL OR SKIPPED REPAIR IS WRITTEN DOWN (AGENTS.md rule 4): an
  -- operator auditing why an anomaly was left untouched needs a durable log row.
  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, metadata)
    VALUES (
      'post_repair_reservation',
      'post',
      'warn',
      'Reservation repair refused: not_found',
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN NULL;
  END IF;

  -- WHY a queued retry keeps its reservation: a retry goes back to the day the
  -- post was reserved for, and a repair must not move it (Appendix A
  -- r4805463538).
  IF v_post.status IN ('processing', 'completed', 'failed')
     OR public.publish_request_is_retry(v_post) THEN
    v_skip_reason := CASE
                       WHEN v_post.status IN ('processing', 'completed', 'failed')
                       THEN 'non_open_status'
                       ELSE 'queued_retry'
                     END;

    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'post_repair_reservation',
      'post',
      'warn',
      'Reservation repair skipped: ' || v_skip_reason,
      v_post.user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', v_skip_reason,
        'post_status', v_post.status,
        'reservation_at', v_post.reservation_at
      ))
    );

    RETURN v_post.reservation_at;
  END IF;

  IF v_post.publish_requested_at IS NOT NULL THEN
    v_res := v_post.publish_requested_at;
  ELSIF v_post.scheduled_at IS NOT NULL AND v_post.scheduled_at > now() THEN
    v_res := v_post.scheduled_at;
  ELSIF v_post.scheduled_at IS NOT NULL THEN
    v_res := now();
  ELSIF EXISTS (SELECT 1 FROM public.tiktok_review_submissions s
                 WHERE s.post_id = p_post_id) THEN
    -- An unscheduled review post keeps the day it was created on: it was
    -- written on that day, and a missing creation date falls back to now
    -- (Appendix A r4805463492).
    v_res := COALESCE(v_post.created_at, now());
  ELSE
    v_res := NULL;  -- parked
  END IF;

  -- WHY the targets are recomputed: the row is written as if it were written
  -- now, so it reserves the TikTok accounts it targets. A parked row keeps no
  -- reservation and therefore no targets.
  IF v_res IS NULL THEN
    v_targets := v_post.tiktok_reserved_account_ids;
  ELSE
    v_targets := public.post_tiktok_targets(
                   v_post.user_id, v_post.platforms, v_post.metadata);
  END IF;

  UPDATE public.posts
     SET reservation_at = v_res,
         reservation_rule_version = 2,
         tiktok_reserved_account_ids = v_targets
   WHERE id = p_post_id;

  RETURN v_res;
END;
$$;

COMMENT ON FUNCTION public.post_repair_reservation(uuid) IS
  'The distinct repair path of the enabling audit: recomputes the reservation of one post as if it were written now.';

ALTER FUNCTION public.post_repair_reservation(uuid) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.post_repair_reservation(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_repair_reservation(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 7.6 The mode-gated review submission (Appendix A r4805463394)
-- ---------------------------------------------------------------------------
-- A scheduled review is a reservation of a publish time, so in reservation
-- mode a review that was consented for a time in the past is a legitimate
-- write: the consent exists and the reservation counts the day the post was
-- written on. In creation_date mode the rule of today stands unchanged, so
-- the lifecycle suite of the baseline stays exactly as green as it was.
--
-- The body is the baseline body of
-- 20261002150000_tiktok_review_lifecycle.sql, with exactly one change: the
-- schedule validation reads the mode in force.
CREATE OR REPLACE FUNCTION public.tiktok_review_submit(
  p_user_id uuid,
  p_draft_id uuid,
  p_expected_revision integer,
  p_request_id uuid,
  p_mode text,
  p_scheduled_at timestamptz,
  p_time_zone text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.tiktok_review_submissions%ROWTYPE;
  v_draft public.tiktok_review_drafts%ROWTYPE;
  v_settings jsonb;
  v_disclose boolean;
  v_your_brand boolean;
  v_branded_content boolean;
  v_submission_id uuid;
  v_post_id uuid;
  v_dispatch_state text;
  v_post_status text;
  v_metadata jsonb;
BEGIN
  -- 1. Idempotent replay: the same user + request_id returns the original
  -- submission, never a second post.
  SELECT * INTO v_existing
  FROM public.tiktok_review_submissions s
  WHERE s.user_id = p_user_id AND s.request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.draft_id <> p_draft_id THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_REUSED' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object(
      'submission_id', v_existing.id,
      'post_id', v_existing.post_id,
      'mode', v_existing.mode,
      'scheduled_at', v_existing.scheduled_at,
      'dispatch_state', v_existing.dispatch_state,
      'created', false
    );
  END IF;

  -- 2. Lock the draft and validate the transition.
  SELECT * INTO v_draft
  FROM public.tiktok_review_drafts d
  WHERE d.id = p_draft_id AND d.user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_draft.revision <> p_expected_revision THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_REVISION_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  -- A concurrent call with the same request_id may have committed while this
  -- one waited on the row lock; replay its result instead of refusing.
  SELECT * INTO v_existing
  FROM public.tiktok_review_submissions s
  WHERE s.user_id = p_user_id AND s.request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.draft_id <> p_draft_id THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_REUSED' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object(
      'submission_id', v_existing.id,
      'post_id', v_existing.post_id,
      'mode', v_existing.mode,
      'scheduled_at', v_existing.scheduled_at,
      'dispatch_state', v_existing.dispatch_state,
      'created', false
    );
  END IF;
  IF v_draft.state <> 'pending_review' THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_INVALID_STATE' USING ERRCODE = 'P0001';
  END IF;
  IF v_draft.media_file_id IS NULL THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_MEDIA_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF p_mode = 'scheduled' THEN
    -- WHY the mode is read here: in reservation mode the publish time of a
    -- review is the instant the reservation counts, and a review that was
    -- consented for a time in the past is a legitimate write. In
    -- creation_date mode the rule of today stands: a scheduled review may not
    -- be consented for a time in the past.
    IF p_scheduled_at IS NULL
       OR (public.post_quota_mode() <> 'reservation' AND p_scheduled_at <= now()) THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_mode = 'now' THEN
    IF p_scheduled_at IS NOT NULL THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
  END IF;

  -- 3. Build the published snapshot from the locked draft row, not from
  -- handler input, so the published post is exactly the reviewed revision.
  v_settings := COALESCE(v_draft.settings, '{}'::jsonb);
  v_disclose := COALESCE(v_settings->'disclose' = 'true'::jsonb, false);
  v_your_brand := COALESCE(v_settings->'yourBrand' = 'true'::jsonb, false);
  v_branded_content := COALESCE(v_settings->'brandedContent' = 'true'::jsonb, false);

  -- gen_random_uuid() is built into pg_catalog (PG13+), which is always on
  -- the search path, so the pinned search_path needs no extensions schema.
  v_submission_id := gen_random_uuid();
  v_dispatch_state :=
    CASE WHEN p_mode = 'scheduled' THEN 'scheduled' ELSE 'pending_dispatch' END;
  v_post_status :=
    CASE WHEN p_mode = 'scheduled' THEN 'scheduled' ELSE 'pending' END;

  v_metadata := jsonb_build_object(
    'selected_account_ids', jsonb_build_array(v_draft.social_account_id),
    'schedule_timezone', p_time_zone,
    'tiktok_review_submission_id', v_submission_id,
    'tiktok_privacy_level', v_settings->>'privacy',
    'tiktok_title', v_draft.caption,
    'tiktok_allow_comment', COALESCE(v_settings->'allowComment' = 'true'::jsonb, false),
    'tiktok_allow_duet', COALESCE(v_settings->'allowDuet' = 'true'::jsonb, false),
    'tiktok_allow_stitch', COALESCE(v_settings->'allowStitch' = 'true'::jsonb, false),
    'tiktok_ai_generated', COALESCE(v_settings->'aiGenerated' = 'true'::jsonb, false),
    'tiktok_disclose_content', v_disclose,
    'tiktok_your_brand', (v_disclose AND v_your_brand),
    'tiktok_branded_content', (v_disclose AND v_branded_content)
  );

  INSERT INTO public.posts (
    user_id, caption, platforms, media_file_ids, status, scheduled_at,
    source, metadata
  ) VALUES (
    p_user_id,
    v_draft.caption,
    ARRAY['tiktok'],
    ARRAY[v_draft.media_file_id],
    v_post_status,
    p_scheduled_at,
    'tiktok_review',
    v_metadata
  )
  RETURNING id INTO v_post_id;

  -- 4. Consent receipt: bound to user, account, revision, media, settings and
  -- the requested publish time.
  INSERT INTO public.tiktok_review_submissions (
    id, draft_id, user_id, social_account_id, revision, request_id,
    post_id, mode, scheduled_at, time_zone, snapshot, consented_at, dispatch_state
  ) VALUES (
    v_submission_id,
    v_draft.id,
    p_user_id,
    v_draft.social_account_id,
    v_draft.revision,
    p_request_id,
    v_post_id,
    p_mode,
    p_scheduled_at,
    p_time_zone,
    jsonb_build_object(
      'caption', v_draft.caption,
      'media_file_id', v_draft.media_file_id,
      'media_duration_sec', v_draft.media_duration_sec,
      'settings', v_settings,
      'social_account_id', v_draft.social_account_id,
      'revision', v_draft.revision
    ),
    now(),
    v_dispatch_state
  );

  -- 5. The draft is consumed.
  UPDATE public.tiktok_review_drafts
  SET state = 'submitted'
  WHERE id = p_draft_id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'submission_id', v_submission_id,
    'post_id', v_post_id,
    'mode', p_mode,
    'scheduled_at', p_scheduled_at,
    'dispatch_state', v_dispatch_state,
    'created', true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7.7 The browser writes to platform_posts are closed (Appendix A r4805463481)
-- ---------------------------------------------------------------------------
-- A browser may read its own platform_posts and delete the rows it no longer
-- needs, but it may not write them. A row of platform_posts is the record of a
-- publication: a forged row would let a caller claim a publication it never
-- made, and a rewritten row would hide one it did. The publisher writes these
-- rows with its own role, and the deletion a browser may still do removes the
-- rows of its own posts only.
DROP POLICY IF EXISTS "Users can insert own platform posts" ON public.platform_posts;
DROP POLICY IF EXISTS "Users can update own platform posts" ON public.platform_posts;
REVOKE INSERT, UPDATE ON TABLE public.platform_posts FROM anon, authenticated;

-- ============================================================================
-- 8. The triggers of §8
-- ============================================================================
-- The order matters and is asserted by the test suite:
--   BEFORE ROW: trg_enforce_post_quota_on_insert   (existing, legacy rule)
--              trg_posts_a_guard_public_write
--              trg_posts_drop_request_on_reschedule (existing)
--              trg_posts_pin_publish_requested_at  (existing)
--              trg_tiktok_review_guard_post_update  (existing, UPDATE)
--              trg_zzz_posts_compute_reservation
--   AFTER ROW:   trg_partner_post_scheduled         (existing)
--   AFTER STATEMENT: trg_posts_admit_insert, trg_posts_admit_update
--
-- Postgres fires same-kind triggers in alphabetical name order, so the
-- compute trigger ("z") is the last BEFORE ROW trigger on posts and the guard
-- ("a") is the first of the posts_* family. The legacy quota trigger
-- (trg_enforce_post_quota_on_insert) sorts before both, which is exactly
-- what PR 1 needs: the creation-date rule of today keeps counting the
-- creation date it was given, before the guard fills created_at.
--
-- The review guard of the TikTok lifecycle (20261003120000) sorts between the
-- request pin and the compute trigger: its name starts with "trg_t", and
-- "trg_zzz..." is the last of them. The compute trigger therefore sees the
-- result of every other BEFORE ROW trigger on the row, which is what the
-- verification of 20261209110000 asserts.

DROP TRIGGER IF EXISTS trg_posts_a_guard_public_write ON public.posts;
CREATE TRIGGER trg_posts_a_guard_public_write
  BEFORE INSERT OR UPDATE ON public.posts
  FOR EACH ROW
  EXECUTE FUNCTION public.posts_guard_public_write();

DROP TRIGGER IF EXISTS trg_zzz_posts_compute_reservation ON public.posts;
CREATE TRIGGER trg_zzz_posts_compute_reservation
  BEFORE INSERT OR UPDATE ON public.posts
  FOR EACH ROW
  EXECUTE FUNCTION public.posts_compute_reservation();

DROP TRIGGER IF EXISTS trg_posts_admit_insert ON public.posts;
CREATE TRIGGER trg_posts_admit_insert
  AFTER INSERT ON public.posts
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.posts_admit_reservations();

DROP TRIGGER IF EXISTS trg_posts_admit_update ON public.posts;
CREATE TRIGGER trg_posts_admit_update
  AFTER UPDATE ON public.posts
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.posts_admit_reservations();

-- ============================================================================
-- 9. The functions that change (§4.7)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 9.1 can_create_post(): SECURITY INVOKER, and anon loses EXECUTE (§4.7)
-- ---------------------------------------------------------------------------
-- current_user does not identify the caller inside a SECURITY DEFINER
-- function: there it is the function owner. The wrapper is therefore
-- SECURITY INVOKER, so at entry current_user is the real role.
--
--   * service_role: the answer for the user it acts for.
--   * otherwise: auth.uid() must be not null and equal to the argument.
--
-- An authenticated session without claims, a JWT for another user and anon
-- all get a refusal. This is one of the three intended exceptions of PR 1.
CREATE OR REPLACE FUNCTION public.can_create_post(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN false;
  END IF;

  IF current_user = 'service_role' THEN
    RETURN COALESCE((public.post_quota_check_service(p_user_id, now(), NULL) ->> 'allowed')::boolean, false);
  END IF;

  v_uid := auth.uid();

  IF v_uid IS NULL OR v_uid <> p_user_id THEN
    RAISE EXCEPTION 'can_create_post: the caller may only ask about its own quota'
      USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE((public.post_quota_check_self(now(), NULL) ->> 'allowed')::boolean, false);
END;
$$;

COMMENT ON FUNCTION public.can_create_post(uuid) IS
  'True if the caller may create a post for the given user. The service role may ask about anybody; everybody else only about itself.';

-- The grants of 20260804120000 are replaced: anon loses EXECUTE, and the
-- function is no longer SECURITY DEFINER.
REVOKE ALL ON FUNCTION public.can_create_post(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.can_create_post(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 9.2 enforce_post_quota_on_insert(): one line (§4.7)
-- ---------------------------------------------------------------------------
-- In reservation mode the admission trigger of §4.5 is the authority, so the
-- legacy trigger returns at once. In creation_date mode the body is today's,
-- unchanged.
CREATE OR REPLACE FUNCTION public.enforce_post_quota_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_max_day integer;
  v_max_month integer;
  v_posts_today integer;
  v_posts_month integer;
  v_next_day timestamptz := date_trunc('day', now()) + interval '1 day';
  v_next_month timestamptz := date_trunc('month', now()) + interval '1 month';
BEGIN
  -- In reservation mode the statement-level admission trigger is the
  -- authority. This trigger would count the creation date, which the
  -- reservation rule does not use.
  IF public.post_quota_mode() = 'reservation' THEN
    RETURN NEW;
  END IF;

  IF NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'POST_QUOTA_DENIED: user_id is required'
      USING ERRCODE = 'check_violation';
  END IF;

  IF public.has_role(NEW.user_id, 'admin'::public.app_role) THEN
    RETURN NEW;
  END IF;

  -- The row exists to be locked and to hold counters. Limits stay NULL.
  INSERT INTO public.user_quotas (
    user_id, posts_this_month, posts_today, quota_reset_date, daily_reset_date,
    max_profiles, max_social_accounts, max_posts_per_month,
    max_posts_per_day, max_media_uploads_per_day
  ) VALUES (
    NEW.user_id, 0, 0, v_next_month, v_next_day,
    NULL, NULL, NULL, NULL, NULL
  )
  ON CONFLICT (user_id) DO NOTHING;

  -- Serialize concurrent inserts for this user.
  PERFORM 1 FROM public.user_quotas WHERE user_id = NEW.user_id FOR UPDATE;

  SELECT e.max_posts_per_day, e.max_posts_per_month
  INTO v_max_day, v_max_month
  FROM public.effective_user_quotas(NEW.user_id) e;

  SELECT COUNT(*)::integer INTO v_posts_today
  FROM public.posts
  WHERE user_id = NEW.user_id AND created_at >= date_trunc('day', now());

  SELECT COUNT(*)::integer INTO v_posts_month
  FROM public.posts
  WHERE user_id = NEW.user_id AND created_at >= date_trunc('month', now());

  IF v_max_day IS DISTINCT FROM -1 AND v_posts_today >= v_max_day THEN
    RAISE EXCEPTION 'POST_QUOTA_DAILY_EXCEEDED: Daily post limit of % reached. Upgrade your plan or try again tomorrow.', v_max_day
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_max_month IS DISTINCT FROM -1 AND v_posts_month >= v_max_month THEN
    RAISE EXCEPTION 'POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit of % reached. Upgrade your plan or wait until next month.', v_max_month
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.user_quotas
  SET posts_today       = v_posts_today + 1,
      posts_this_month  = v_posts_month + 1,
      daily_reset_date  = v_next_day,
      quota_reset_date  = v_next_month,
      updated_at        = now()
  WHERE user_id = NEW.user_id;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.enforce_post_quota_on_insert() IS
  'Trigger fn: the legacy creation-date quota rule. Returns at once in reservation mode, where the admission trigger is the authority.';

-- ---------------------------------------------------------------------------
-- 9.3 The retry predicate is column-based (Appendix A r4805463447)
-- ---------------------------------------------------------------------------
-- publish_request_is_retry() read the marker out of metadata, which the
-- owner can write. The column retry_request_at is the attempt identity now,
-- and the metadata marker is consulted only for a row the backfill has not
-- reached yet (a legacy row), and it can never be written by a browser.
--
-- The old two-argument overload is dropped, so the metadata-only predicate
-- cannot be reached at all.
DROP FUNCTION IF EXISTS public.publish_request_is_retry(timestamptz, jsonb);

CREATE OR REPLACE FUNCTION public.publish_request_is_retry(p_post public.posts)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_marker timestamptz;
BEGIN
  -- A settled row is not a queued retry. A queued retry is a row whose request
  -- is still live: it is pending or scheduled and it carries a request. A row
  -- that has been published, that failed or that is being published keeps the
  -- attempt identity it had, but the attempt is over, so the row is not frozen
  -- and a retry of it may be queued.
  IF p_post.status IS NULL
     OR p_post.status NOT IN ('pending', 'scheduled')
     OR p_post.publish_requested_at IS NULL THEN
    RETURN false;
  END IF;

  -- The column is the authority.
  IF p_post.retry_request_at IS NOT NULL THEN
    RETURN COALESCE(p_post.retry_request_at = p_post.publish_requested_at, false);
  END IF;

  -- A legacy row the backfill has not reached yet still carries its marker in
  -- metadata. The marker is the only record such a row has, and the guard
  -- keeps a browser from writing it.
  IF p_post.reservation_rule_version IS NOT NULL THEN
    RETURN false;
  END IF;

  BEGIN
    v_marker := (p_post.metadata -> 'retry_request' ->> 'requested_at')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR invalid_datetime_format THEN
    -- A malformed marker reads as "no marker", never as a failure.
    v_marker := NULL;
  END;

  RETURN coalesce(v_marker = p_post.publish_requested_at, false);
END;
$$;

COMMENT ON FUNCTION public.publish_request_is_retry(posts) IS
  'True when the post''s current request is a queued retry: the row is pending or scheduled, it carries a request, and the retry_request_at column is the authority. The metadata marker is read only for a row the backfill has not reached yet.';

ALTER FUNCTION public.publish_request_is_retry(public.posts) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.publish_request_is_retry(posts) FROM PUBLIC, anon, authenticated;
-- WHY the browser roles may call it: the guard trigger is SECURITY INVOKER, so
-- it runs as the role that issued the statement and needs to call this
-- predicate to tell a queued retry from an ordinary row. The function is a
-- pure test of the row it is handed and reads no table, so it discloses
-- nothing a caller does not already hold.
GRANT EXECUTE ON FUNCTION public.publish_request_is_retry(posts)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 9.4 request_immediate_publish(): the column-based predicate (§4.7)
-- ---------------------------------------------------------------------------
-- The body is otherwise today's: a scheduled post published early gets
-- scheduled_at = now() as well.
CREATE OR REPLACE FUNCTION public.request_immediate_publish(p_post_id uuid, p_user_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_requested_at timestamptz := now();
  v_refusal_reason text;
BEGIN
  -- Row lock first, as request_post_retry does, so a retry committing in
  -- between cannot be overwritten by a decision made on the older row.
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id
     AND user_id = p_user_id
   FOR UPDATE;

  -- EVERY REFUSAL IS WRITTEN DOWN (AGENTS.md rule 4): an immediate publish
  -- request refused silently hides why publishing never started.
  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'request_immediate_publish',
      'post',
      'warn',
      'Immediate publish request refused: not_found',
      p_user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN NULL;
  END IF;

  IF v_post.status NOT IN ('pending', 'scheduled')
     OR v_post.source IS NOT DISTINCT FROM 'tiktok_review' THEN
    v_refusal_reason := CASE
                          WHEN v_post.source IS NOT DISTINCT FROM 'tiktok_review'
                          THEN 'review_post'
                          ELSE 'non_open_status'
                        END;

    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'request_immediate_publish',
      'post',
      'warn',
      'Immediate publish request refused: ' || v_refusal_reason,
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', v_refusal_reason,
        'post_status', v_post.status,
        'post_source', v_post.source
      ))
    );

    RETURN NULL;
  END IF;

  IF public.publish_request_is_retry(v_post) THEN
    RETURN v_post.publish_requested_at;
  END IF;

  -- scheduled_at is written only when the post is actually scheduled.
  IF v_post.scheduled_at IS NULL THEN
    UPDATE public.posts SET publish_requested_at = v_requested_at WHERE id = p_post_id;
  ELSE
    UPDATE public.posts
       SET publish_requested_at = v_requested_at,
           scheduled_at = v_requested_at
     WHERE id = p_post_id;
  END IF;

  RETURN v_requested_at;
END;
$$;

COMMENT ON FUNCTION public.request_immediate_publish(uuid, uuid) IS
  'Stamps a publish request on a pending or scheduled post and returns the stamp it wrote.';

REVOKE ALL ON FUNCTION public.request_immediate_publish(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_immediate_publish(uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 9.5 posts_drop_request_on_reschedule(): the column-based predicate (§4.7)
-- ---------------------------------------------------------------------------
-- SECURITY DEFINER: the browser reschedules as authenticated, which may not
-- execute the helpers, and Postgres checks that privilege for the whole IF
-- expression even when an earlier condition is false.
CREATE OR REPLACE FUNCTION public.posts_drop_request_on_reschedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     AND OLD.publish_requested_at IS NOT NULL
     AND NEW.publish_requested_at IS NOT DISTINCT FROM OLD.publish_requested_at
     AND NOT public.publish_request_is_retry(NEW) THEN
    NEW.publish_requested_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.posts_drop_request_on_reschedule() IS
  'Trigger fn: a reschedule drops a request nobody has claimed yet. A queued retry keeps its request.';

REVOKE ALL ON FUNCTION public.posts_drop_request_on_reschedule() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 9.6 request_post_retry(): the attempt identity (§4.7, §4.4 c)
-- ---------------------------------------------------------------------------
-- Two additions: retry_request_at in the UPDATE, and the admission of the new
-- TikTok destinations BEFORE the DELETE of the failed platform_posts rows, so
-- a refusal returns before anything is written.
CREATE OR REPLACE FUNCTION public.request_post_retry(
  p_post_id uuid,
  p_user_id uuid,
  p_account_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_targets uuid[];
  v_platforms text[];
  v_requested_at timestamptz := now();
  v_admission jsonb;
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
   FOR UPDATE;

  -- EVERY REFUSAL IS WRITTEN DOWN (AGENTS.md rule 4): a refusal that returns
  -- without a log row is an afternoon of blind debugging.
  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'request_post_retry',
      'post',
      'warn',
      'Retry request refused: not_found',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  -- The lease length is mcp_claim_post_action's default, the only one its callers use.
  IF v_post.status NOT IN ('failed', 'completed')
     OR v_post.source IS NOT DISTINCT FROM 'tiktok_review'
     OR (v_post.action_claim_id IS NOT NULL AND v_post.action_claimed_at > now() - interval '15 minutes') THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'request_post_retry',
      'post',
      'warn',
      'Retry request refused: not_retryable',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_retryable',
        'post_status', v_post.status
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_retryable');
  END IF;

  IF p_account_ids IS NOT NULL AND cardinality(p_account_ids) > 0 THEN
    SELECT array_agg(DISTINCT sa.id) INTO v_targets
      FROM public.social_accounts sa
     WHERE sa.id = ANY (p_account_ids)
       AND sa.user_id = p_user_id;
  ELSE
    SELECT array_agg(DISTINCT pp.social_account_id) INTO v_targets
      FROM public.platform_posts pp
      JOIN public.social_accounts sa ON sa.id = pp.social_account_id
     WHERE pp.post_id = p_post_id
       AND pp.status = 'failed'
       AND sa.user_id = p_user_id
       AND NOT (
         pp.platform = 'threads'
         AND pp.response_data #>> '{deferred,media_type}' = 'IMAGE'
         AND pp.response_data #>> '{deferred,publish_outcome}' IS NOT DISTINCT FROM 'uncertain'
       );
  END IF;

  -- A destination that is not safe to publish to again is not a target: an
  -- unknown or cancelled outcome, a deferred Threads image, a YouTube upload
  -- that may have created a video, and a publish that is still going out.
  -- The reason is one function, so the agent gate below answers the same
  -- question the same way.
  SELECT array_agg(t) INTO v_targets
    FROM unnest(coalesce(v_targets, ARRAY[]::uuid[])) AS t
   WHERE NOT EXISTS (SELECT 1 FROM public.instagram_story_jobs sj
                      WHERE sj.post_id=p_post_id AND sj.social_account_id=t AND sj.result_id IS NOT NULL)
     AND public.post_retry_block_reason(p_post_id, t) IS NULL
     -- A result that succeeded is not published again. Instagram is the
     -- exception: an account whose story went live still has its failed feed
     -- post to publish.
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_posts pp
        WHERE pp.post_id = p_post_id
          AND pp.social_account_id = t
          AND pp.status = 'success'
          AND NOT (pp.platform = 'instagram'
                   AND EXISTS (SELECT 1 FROM public.platform_posts failed
                                WHERE failed.post_id = p_post_id
                                  AND failed.social_account_id = t
                                  AND failed.status = 'failed'))
     );

  IF v_targets IS NULL OR cardinality(v_targets) = 0 THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'request_post_retry',
      'post',
      'warn',
      'Retry request refused: no_targets',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'no_targets'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'no_targets');
  END IF;

  SELECT array_agg(DISTINCT sa.platform) INTO v_platforms
    FROM public.social_accounts sa
   WHERE sa.id = ANY (v_targets);

  -- The admission of the NEW TikTok destinations, before anything is written:
  -- a refusal returns before the failed rows are deleted and before the post
  -- is stamped.
  --
  -- WHY the pre-classification comes first: a row the backfill has not reached
  -- yet (reservation_rule_version IS NULL) carries no frozen TikTok targets,
  -- and the evidence that would prove them -- the failed platform_posts rows --
  -- is deleted by this very call, right below. The touch classifies the row
  -- while the evidence is still on the table, so the admission below reads the
  -- ORIGINAL destinations of the row and the row keeps its original day and
  -- its recovered accounts.
  IF v_post.reservation_rule_version IS NULL THEN
    UPDATE public.posts
       SET reservation_rule_version = NULL
     WHERE id = p_post_id
    RETURNING * INTO v_post;
  END IF;

  v_admission := public.post_admit_retry_targets(p_post_id, p_user_id, v_targets);
  IF v_admission ->> 'status' = 'refused' THEN
    -- No second log row: post_admit_retry_targets has already written the
    -- refusal of this admission.
    RETURN v_admission;
  END IF;

  -- The failed rows the retry replaces are deleted. The rows that carry the
  -- evidence of what happened stay: an unknown or cancelled outcome keeps its
  -- row, a deferred Threads image keeps its row, and a destination with a
  -- YouTube upload keeps its row.
  DELETE FROM public.platform_posts
   WHERE post_id = p_post_id
     AND status = 'failed'
     AND social_account_id = ANY (v_targets)
     AND NOT EXISTS (SELECT 1 FROM public.instagram_story_jobs sj WHERE sj.result_id=platform_posts.id)
     AND NOT (
       platform = 'threads'
       AND response_data #>> '{deferred,media_type}' = 'IMAGE'
       AND response_data #>> '{deferred,publish_outcome}' IS NOT DISTINCT FROM 'uncertain'
     )
     -- An unknown or cancelled outcome keeps its row: it is the record of what
     -- happened, and it is the evidence that the destination is not retryable.
     -- The coalesce matters: a row without the marker must still be deleted,
     -- because `NOT (NULL IN (...))` is NULL and would keep it for ever.
     AND coalesce(response_data ->> 'publish_outcome', '') NOT IN ('uncertain', 'cancelled')
     AND NOT EXISTS (
       SELECT 1 FROM public.youtube_upload_sessions ys
        WHERE ys.post_id = platform_posts.post_id
          AND ys.social_account_id = platform_posts.social_account_id
          AND ys.state IN ('reconcile', 'open', 'uploaded')
     );

  UPDATE public.posts
     SET status = 'pending',
         publish_requested_at = v_requested_at,
         -- The attempt identity. The column is authoritative from now on;
         -- the marker stays because the publisher reads the targets from it.
         retry_request_at = v_requested_at,
         -- metadata is owner-writable and may hold a non-object; || on a
         -- scalar or array would build an array instead of adding a key.
         metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
                    || jsonb_build_object(
           'retry_request', jsonb_build_object(
             'requested_at', v_requested_at,
             'account_ids', to_jsonb(v_targets),
             'platforms', to_jsonb(v_platforms),
             'prior_status', v_post.status
           )
         )
   WHERE id = p_post_id;

  RETURN jsonb_build_object(
    'status', 'accepted',
    'requested_at', v_requested_at,
    'account_ids', to_jsonb(v_targets),
    'platforms', to_jsonb(v_platforms)
  );
END;
$$;

COMMENT ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) IS
  'Queues a retry of a failed or completed post: the attempt identity (retry_request_at), the targets and the request, in one transaction. The accepted retry contract, plus the exclusion of a YouTube upload that needs manual reconciliation or that already holds a receipt: such an upload may have created a video on the channel, so it is neither targeted nor deleted. A result whose publish outcome is unknown or cancelled is neither targeted nor deleted either, for the same reason: the provider may already hold the publication. The durable reasons live in post_retry_block_reason, so that every gate asks them the same way.';

REVOKE ALL ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 9.7 claim_post_action_processing(): the admission and the snapshot (§4.7)
-- ---------------------------------------------------------------------------
-- The gate is unchanged. The additions: the admission of the new TikTok
-- destinations before the UPDATE, and the snapshot fields of §4.4 d in the
-- result.
CREATE OR REPLACE FUNCTION public.claim_post_action_processing(
  p_post_id uuid,
  p_user_id uuid,
  p_action_claim_id uuid,
  p_target_account_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_targets uuid[];
  v_blocked jsonb;
  v_processing_started_at timestamptz := clock_timestamp();
  v_admission jsonb;
  v_additions uuid[];
  v_allowlist uuid[];
BEGIN
  -- EVERY REFUSAL IS WRITTEN DOWN (AGENTS.md rule 4): a refusal that returns
  -- without a log row is an afternoon of blind debugging.
  IF p_post_id IS NULL OR p_user_id IS NULL OR p_action_claim_id IS NULL THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: missing_argument',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'missing_argument'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'missing_argument');
  END IF;

  -- THE PARENT LOCK. Everything below is read under it.
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: not_found',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_found'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  -- THE EXACT LIVE LEASE.
  IF v_post.action_claim_id IS DISTINCT FROM p_action_claim_id
     OR v_post.action_claimed_at IS NULL
     OR v_post.action_claimed_at <= now() - interval '15 minutes' THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: claim_not_live',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'claim_not_live'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'claim_not_live');
  END IF;

  -- A post that has not finished is being published by somebody else.
  IF v_post.status IS NULL OR v_post.status NOT IN ('failed', 'completed') THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: not_terminal',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'not_terminal',
        'post_status', v_post.status
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_terminal', 'current_status', v_post.status);
  END IF;

  -- The targets are the caller's own accounts.
  SELECT array_agg(DISTINCT sa.id ORDER BY sa.id) INTO v_targets
    FROM public.social_accounts sa
   WHERE sa.id = ANY (p_target_account_ids)
     AND sa.user_id = p_user_id;

  IF v_targets IS NULL OR cardinality(v_targets) = 0 THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: no_targets',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'no_targets'
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', 'no_targets');
  END IF;

  -- THE DURABLE ADMISSIBILITY OF EVERY TARGET, read under the parent lock.
  WITH reasons AS (
    SELECT t AS account_id,
           public.post_retry_block_reason(p_post_id, t) AS reason
      FROM unnest(v_targets) AS t
  )
  SELECT jsonb_agg(jsonb_build_object('account_id', s.account_id, 'reason', s.reason) ORDER BY s.account_id)
    INTO v_blocked
    FROM (
      SELECT r.account_id,
             COALESCE(
               r.reason,
               CASE WHEN EXISTS (
                 SELECT 1 FROM public.platform_posts pp
                  WHERE pp.post_id = p_post_id
                    AND pp.social_account_id = r.account_id
                    AND pp.status = 'success'
               ) THEN 'already_published' END
             ) AS reason
        FROM reasons r
    ) s
   WHERE s.reason IS NOT NULL;

  IF v_blocked IS NOT NULL THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_action_processing',
      'post',
      'warn',
      'Action claim refused: targets_not_admissible',
      COALESCE(v_post.user_id, p_user_id),
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', 'targets_not_admissible',
        'blocked', v_blocked
      ))
    );

    RETURN jsonb_build_object(
      'status', 'refused',
      'reason', 'targets_not_admissible',
      'blocked', v_blocked
    );
  END IF;

  -- The admission of the NEW TikTok destinations, before the UPDATE.
  --
  -- WHY the pre-classification comes first: a row the backfill has not reached
  -- yet (reservation_rule_version IS NULL) carries no frozen TikTok targets,
  -- so the admission below would charge its own original destinations as new
  -- ones, and the allowlist below would be empty. The touch classifies the
  -- row while its evidence is still on the table.
  IF v_post.reservation_rule_version IS NULL THEN
    UPDATE public.posts
       SET reservation_rule_version = NULL
     WHERE id = p_post_id
       AND user_id = p_user_id
    RETURNING * INTO v_post;
  END IF;

  v_admission := public.post_admit_retry_targets(p_post_id, p_user_id, v_targets);
  IF v_admission ->> 'status' = 'refused' THEN
    -- No second log row: post_admit_retry_targets has already written the
    -- refusal of this admission.
    RETURN v_admission;
  END IF;

  -- The dispatch allowlist: the accounts the row reserved and the accounts a
  -- retry of it added. A retry that added a destination reserved it too, so
  -- the union is the allowlist. NULL means "not proven": a row with no
  -- reserved account and no addition has no allowlist at all.
  SELECT COALESCE(array_agg(DISTINCT a.account_id ORDER BY a.account_id), ARRAY[]::uuid[])
    INTO v_additions
    FROM public.post_tiktok_retry_additions a
   WHERE a.post_id = p_post_id;

  IF v_post.tiktok_reserved_account_ids IS NULL AND cardinality(v_additions) = 0 THEN
    v_allowlist := NULL;
  ELSE
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_allowlist
      FROM unnest(COALESCE(v_post.tiktok_reserved_account_ids, ARRAY[]::uuid[])
                  || v_additions) AS x;
  END IF;

  -- The whole gate passed. Only now does the parent move to `processing`.
  UPDATE public.posts
     SET status = 'processing',
         processing_started_at = v_processing_started_at
   WHERE id = p_post_id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'status', 'claimed',
    'processing_started_at', v_processing_started_at,
    'account_ids', to_jsonb(v_targets),
    'user_id', v_post.user_id,
    'platforms', to_jsonb(v_post.platforms),
    'metadata', v_post.metadata,
    'scheduled_at', v_post.scheduled_at,
    'publish_requested_at', v_post.publish_requested_at,
    'retry_request_at', v_post.retry_request_at,
    'reservation_at', v_post.reservation_at,
    'tiktok_reserved_account_ids', to_jsonb(v_allowlist),
    'tiktok_allowlist_enforced',
      (public.post_quota_mode() = 'reservation'
       AND COALESCE((public.post_tiktok_daily_cap_setting() ->> 'enabled')::boolean, false))
  );
END;
$$;

COMMENT ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[]) IS
  'Claims a post for publishing under an action lease, and answers with the snapshot the publisher dispatches from.';

REVOKE ALL ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 9.8 partner_create_post(): one insert (§4.7)
-- ---------------------------------------------------------------------------
-- The id is allocated first, the foreign key is deferred for the length of the
-- call, the binding row is written, and the post is written once with its
-- FINAL scheduled_at and status. The trigger trg_partner_post_scheduled fires
-- exactly once, with the binding visible, and the admission check runs once
-- on the real target day.
--
-- This is one of the three intended exceptions of PR 1: the result shape is
-- unchanged.
CREATE OR REPLACE FUNCTION public.partner_create_post(
  p_workspace_id         UUID,
  p_key_id               UUID,
  p_user_id              UUID,
  p_caption              TEXT,
  p_platforms            TEXT[],
  p_media_file_ids       UUID[],
  p_selected_account_ids UUID[],
  p_scheduled_at         TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id UUID := gen_random_uuid();
  v_row JSONB;
  v_distinct_targets INTEGER;
  v_matching_targets INTEGER;
  v_distinct_media INTEGER;
  v_matching_media INTEGER;
  v_fk TEXT;
BEGIN
  -- TENANCY IS ENFORCED HERE, not only in the TypeScript caller.
  IF p_key_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.partner_api_keys k
     WHERE k.id = p_key_id AND k.workspace_id = p_workspace_id
  ) THEN
    RAISE EXCEPTION 'partner_create_post: key % is not in workspace % (cross-tenant pairing refused)',
      p_key_id, p_workspace_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT count(DISTINCT t) INTO v_distinct_targets FROM unnest(p_selected_account_ids) AS t;
  IF coalesce(v_distinct_targets, 0) = 0 THEN
    RAISE EXCEPTION 'partner_create_post: at least one target account is required'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(DISTINCT sa.id) INTO v_matching_targets
    FROM public.social_accounts sa
   WHERE sa.id = ANY (p_selected_account_ids)
     AND sa.workspace_id = p_workspace_id
     AND sa.user_id = p_user_id;
  IF v_matching_targets <> v_distinct_targets THEN
    RAISE EXCEPTION 'partner_create_post: a target account is not owned by user % in workspace % (cross-tenant pairing refused)',
      p_user_id, p_workspace_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT count(DISTINCT m) INTO v_distinct_media FROM unnest(coalesce(p_media_file_ids, ARRAY[]::uuid[])) AS m;
  IF v_distinct_media > 0 THEN
    SELECT count(DISTINCT mf.id) INTO v_matching_media
      FROM public.media_files mf
     WHERE mf.id = ANY(p_media_file_ids) AND mf.workspace_id = p_workspace_id;
    IF v_matching_media <> v_distinct_media THEN
      RAISE EXCEPTION 'partner_create_post: a media file is not in workspace % (cross-tenant pairing refused)',
        p_workspace_id USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  -- The foreign key is read from the catalog, never assumed, and it is
  -- deferred only for the length of this call.
  SELECT c.conname INTO v_fk
    FROM pg_constraint c
   WHERE c.conrelid = 'public.partner_api_posts'::regclass
     AND c.contype = 'f'
     AND c.conkey = ARRAY[
       (SELECT attnum FROM pg_attribute
         WHERE attrelid = 'public.partner_api_posts'::regclass AND attname = 'post_id')];

  IF v_fk IS NULL THEN
    RAISE EXCEPTION 'partner_create_post: the partner binding foreign key is missing'
      USING ERRCODE = 'internal_error';
  END IF;

  EXECUTE format('SET CONSTRAINTS %I DEFERRED', v_fk);

  -- The binding row first: the trigger below attributes the post by its
  -- authoritative binding, never by the metadata fallback.
  INSERT INTO public.partner_api_posts (post_id, workspace_id, key_id)
  VALUES (v_id, p_workspace_id, p_key_id);

  -- ONE insert, with the final schedule and status.
  INSERT INTO public.posts (
    id, user_id, caption, platforms, media_file_ids, status, scheduled_at,
    metadata, source
  ) VALUES (
    v_id,
    p_user_id,
    coalesce(p_caption, ''),
    coalesce(p_platforms, ARRAY[]::text[]),
    coalesce(p_media_file_ids, ARRAY[]::uuid[]),
    CASE WHEN p_scheduled_at IS NULL THEN 'pending' ELSE 'scheduled' END,
    p_scheduled_at,
    jsonb_build_object(
      'selected_account_ids',
      to_jsonb(coalesce(p_selected_account_ids, ARRAY[]::uuid[]))
    ),
    'partner_api'
  );

  -- The key is validated and the mode is restored before the function
  -- returns, so a binding without a post is still refused afterwards.
  EXECUTE format('SET CONSTRAINTS %I IMMEDIATE', v_fk);

  SELECT to_jsonb(p) INTO v_row FROM public.posts p WHERE p.id = v_id;
  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION public.partner_create_post(uuid, uuid, uuid, text, text[], uuid[], uuid[], timestamptz) IS
  'Creates a partner post and its addressability binding in one transaction, with ONE insert of the post row.';

REVOKE ALL ON FUNCTION public.partner_create_post(UUID, UUID, UUID, TEXT, TEXT[], UUID[], UUID[], TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_create_post(UUID, UUID, UUID, TEXT, TEXT[], UUID[], UUID[], TIMESTAMPTZ)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 9.9 claim_post_processing(): the one claim (§4.4 d)
-- ---------------------------------------------------------------------------
-- SECURITY DEFINER, service_role only. It locks the row and moves it to
-- `processing` only when an accepted request or a due schedule holds, and it
-- returns the row the publisher dispatches from.
--
-- The refusals of the strict claim are active when the public guard is on.
-- Before that the function applies exactly today's predicates, so PR 2 can
-- ship ahead of the switch.
--
-- A TikTok review post is accepted only when its submission allows a dispatch
-- AND the row still matches the consented submission -- on the unscheduled
-- branch and on the due branch alike (Appendix A r4805463424).
--
-- A row that has already settled, or that is being published, is refused with
-- 'not_claimable': it is gone from the set of claimable rows, whatever request
-- the caller expected.
CREATE OR REPLACE FUNCTION public.claim_post_processing(
  p_post_id                      uuid,
  p_expected_scheduled_at         timestamptz,
  p_expect_unscheduled           boolean,
  p_expected_publish_requested_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_sub  public.tiktok_review_submissions%ROWTYPE;
  v_strict boolean := public.post_public_guard_enabled();
  v_processing_started_at timestamptz;
  v_additions uuid[];
  v_allowlist uuid[];
  v_is_review boolean := false;
  v_review_scheduled boolean := false;
  -- THE REFUSAL EXIT (AGENTS.md rule 4): every refusal that returns early
  -- names its reason and its detail here, and the single exit below writes
  -- the log row and answers. A silent exit is how hours of no publishing turn
  -- into an afternoon of blind debugging.
  v_refusal_reason text;
  v_refusal_detail text;
BEGIN
  -- WHY the stamp is taken once: the answer must carry the same instant the row
  -- was stamped with, or the caller compares two different moments.
  v_processing_started_at := clock_timestamp();

  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id
   FOR UPDATE;

  -- THE GATE. Every refusal below leaves this block through its single exit,
  -- so the order of the checks is the order they had before, and every one of
  -- them is written down.
  <<claim_gate>>
  BEGIN
    IF NOT FOUND THEN
      v_refusal_reason := 'not_found';
      v_refusal_detail := 'post_not_found';
      EXIT claim_gate;
    END IF;

    -- A TikTok review post: the dispatch state of its submission must allow a
    -- dispatch, and the row must still match what was consented.
    IF v_post.source IS NOT DISTINCT FROM 'tiktok_review' THEN
      v_is_review := true;

      SELECT * INTO v_sub
        FROM public.tiktok_review_submissions s
       WHERE s.post_id = v_post.id
       ORDER BY s.revision DESC
       LIMIT 1;

      IF NOT FOUND THEN
        v_refusal_reason := 'review_not_dispatchable';
        v_refusal_detail := 'missing_review_submission';
        EXIT claim_gate;
      END IF;

      -- The dispatch state: a scheduled review waits for its time and an
      -- immediate one waits for its dispatch. Any other state is not
      -- dispatchable.
      --
      -- An immediate review is dispatchable in two states: 'pending_dispatch',
      -- before the dispatch started, and 'dispatching', while it runs. The
      -- dispatch sets the second state before it calls the publisher, so the
      -- claim of a row whose dispatch is under way must not be refused.
      IF v_sub.mode = 'scheduled' THEN
        v_review_scheduled := true;
        IF v_sub.dispatch_state <> 'scheduled' THEN
          v_refusal_reason := 'review_not_dispatchable';
          v_refusal_detail := 'invalid_dispatch_state';
          EXIT claim_gate;
        END IF;
      ELSIF v_sub.mode = 'now' THEN
        IF v_sub.dispatch_state NOT IN ('dispatching', 'pending_dispatch') THEN
          v_refusal_reason := 'review_not_dispatchable';
          v_refusal_detail := 'invalid_dispatch_state';
          EXIT claim_gate;
        END IF;
      ELSE
        v_refusal_reason := 'review_not_dispatchable';
        v_refusal_detail := 'invalid_dispatch_state';
        EXIT claim_gate;
      END IF;

      -- A review that was already published is not dispatchable again: the
      -- provider id is the record of the publication, and a second dispatch of
      -- the same review would publish it twice.
      IF v_sub.provider_publish_id IS NOT NULL THEN
        v_refusal_reason := 'review_not_dispatchable';
        v_refusal_detail := 'already_published';
        EXIT claim_gate;
      END IF;

      -- The consented schedule: a scheduled review may not be moved to another
      -- time than the one the owner consented to, and an immediate review may
      -- not carry a schedule at all. The test is unconditional: a row whose
      -- schedule was cleared is a mismatch, not a pass.
      IF v_sub.mode = 'scheduled' THEN
        IF v_sub.scheduled_at IS DISTINCT FROM v_post.scheduled_at THEN
          v_refusal_reason := 'review_consent_mismatch';
          v_refusal_detail := 'scheduled_mismatch';
          EXIT claim_gate;
        END IF;
      ELSIF v_sub.mode = 'now' THEN
        IF v_post.scheduled_at IS NOT NULL THEN
          v_refusal_reason := 'review_consent_mismatch';
          v_refusal_detail := 'immediate_has_schedule';
          EXIT claim_gate;
        END IF;
      END IF;

      -- The consented account: the post must target exactly the account of the
      -- submission and nothing else (Appendix A r4805463424).
      IF v_post.platforms IS DISTINCT FROM ARRAY['tiktok'::text]
         OR public.post_tiktok_targets(v_post.user_id, v_post.platforms, v_post.metadata)
            IS DISTINCT FROM ARRAY[v_sub.social_account_id] THEN
        v_refusal_reason := 'review_consent_mismatch';
        v_refusal_detail := 'target_mismatch';
        EXIT claim_gate;
      END IF;
    END IF;

    -- A row that has already settled, or that is being published, cannot be
    -- claimed again. The answer is 'not_claimable', whatever the request the
    -- caller expected: the row is gone from the set of claimable rows.
    IF v_post.status IS NULL OR v_post.status NOT IN ('pending', 'scheduled') THEN
      v_refusal_reason := 'not_claimable';
      v_refusal_detail := 'non_open_status';
      EXIT claim_gate;
    END IF;

    -- WHY a strict claim of a due schedule may not carry a request: the request
    -- path and the due path disagree about the time, and a sweep that selected
    -- the row before the request was accepted would claim a row the request
    -- owns (Appendix A r4805463550).
    IF v_strict
       AND v_post.publish_requested_at IS NOT NULL
       AND NOT (p_expected_publish_requested_at IS NOT NULL
                AND v_post.publish_requested_at = p_expected_publish_requested_at) THEN
      v_refusal_reason := 'request_mismatch';
      v_refusal_detail := 'request_mismatch';
      EXIT claim_gate;
    END IF;

    -- The accepted request: the row is pending or scheduled and its request
    -- equals the expectation. A scheduled review is not covered: its time is
    -- the consented one, and a request may not move it.
    IF v_post.status IN ('pending', 'scheduled')
       AND v_post.publish_requested_at IS NOT NULL
       AND p_expected_publish_requested_at IS NOT NULL
       AND v_post.publish_requested_at = p_expected_publish_requested_at
       AND NOT (v_is_review AND v_review_scheduled) THEN
      -- accepted
    ELSIF v_post.status IN ('pending', 'scheduled')
        AND COALESCE(p_expect_unscheduled, false)
        AND v_post.scheduled_at IS NULL
        AND v_is_review THEN
      -- a review post without a schedule
    ELSIF v_post.status IN ('pending', 'scheduled')
        AND NOT COALESCE(p_expect_unscheduled, false)
        AND v_post.scheduled_at IS NOT NULL
        AND v_post.scheduled_at = p_expected_scheduled_at
        AND (NOT v_strict OR v_post.scheduled_at <= now()) THEN
      -- a due schedule
    ELSIF NOT v_strict AND v_post.status IN ('pending', 'scheduled') THEN
      -- Before the guard is on the function applies today's predicates: a
      -- pending or scheduled row may be claimed.
      NULL;
    ELSE
      v_refusal_reason := 'not_claimable';
      v_refusal_detail := 'claim_condition_unmet';
      EXIT claim_gate;
    END IF;
  END claim_gate;

  -- THE SINGLE REFUSAL EXIT (AGENTS.md rule 4). One row per refusal, written
  -- before the answer is returned, so a refusal that nobody can explain is
  -- still on the record. The row carries the post, the reason and the detail
  -- of the check that refused: no token, no secret, no person.
  IF v_refusal_reason IS NOT NULL THEN
    INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
    VALUES (
      'claim_post_processing',
      'post',
      'warn',
      'Publishing claim refused: ' || v_refusal_reason,
      v_post.user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'post_id', p_post_id,
        'reason', v_refusal_reason,
        'detail', v_refusal_detail,
        'post_status', v_post.status,
        'post_source', v_post.source,
        'strict_guard', v_strict
      ))
    );

    RETURN jsonb_build_object('status', 'refused', 'reason', v_refusal_reason);
  END IF;

  -- The dispatch allowlist: the accounts the row reserved and the accounts a
  -- retry of it added. A retry that added a destination reserved it too, so
  -- the union is the allowlist. NULL means "not proven": a row with no
  -- reserved account and no addition has no allowlist at all.
  SELECT COALESCE(array_agg(DISTINCT a.account_id ORDER BY a.account_id), ARRAY[]::uuid[])
    INTO v_additions
    FROM public.post_tiktok_retry_additions a
   WHERE a.post_id = p_post_id;

  IF v_post.tiktok_reserved_account_ids IS NULL AND cardinality(v_additions) = 0 THEN
    v_allowlist := NULL;
  ELSE
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO v_allowlist
      FROM unnest(COALESCE(v_post.tiktok_reserved_account_ids, ARRAY[]::uuid[])
                  || v_additions) AS x;
  END IF;

  UPDATE public.posts
     SET status = 'processing',
         processing_started_at = v_processing_started_at
   WHERE id = p_post_id;

  RETURN jsonb_build_object(
    'status', 'claimed',
    'user_id', v_post.user_id,
    'platforms', to_jsonb(v_post.platforms),
    'metadata', v_post.metadata,
    'scheduled_at', v_post.scheduled_at,
    'publish_requested_at', v_post.publish_requested_at,
    'retry_request_at', v_post.retry_request_at,
    'processing_started_at', v_processing_started_at,
    'reservation_at', v_post.reservation_at,
    'tiktok_reserved_account_ids', to_jsonb(v_allowlist),
    'tiktok_allowlist_enforced',
      (public.post_quota_mode() = 'reservation'
       AND COALESCE((public.post_tiktok_daily_cap_setting() ->> 'enabled')::boolean, false))
  );
END;
$$;

COMMENT ON FUNCTION public.claim_post_processing(uuid, timestamptz, boolean, timestamptz) IS
  'Claims a post for publishing and answers with the snapshot the publisher dispatches from.';

ALTER FUNCTION public.claim_post_processing(uuid, timestamptz, boolean, timestamptz) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.claim_post_processing(uuid, timestamptz, boolean, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_post_processing(uuid, timestamptz, boolean, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';
