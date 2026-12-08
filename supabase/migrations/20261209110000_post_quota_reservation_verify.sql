-- ============================================================================
-- PR 1, step 4 of 5 (the schema-time half): the verification migration.
--
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 4.7, step 4.
--
-- WHAT THIS MIGRATION ASSERTS
--   Everything that is true right after the schema step of PR 1 and that
--   must not drift:
--     1. the four server-owned columns, with their types;
--     2. the creation-date check, still NOT VALID (it is validated in its
--        own step, after the backfill);
--     3. the partner key, deferrable;
--     4. the two settings rows, INERT;
--     5. the functions: they exist, they pin their search path, the definer
--        ones are definer, and the ACLs are the ones of section 4.7;
--     6. the triggers: they exist, they fire in the order of section 4.2,
--        and the guard is an invoker while the compute trigger is a definer;
--     7. the retry additions table, service role only.
--
-- WHAT IT DOES NOT ASSERT
--   The state the backfill and the index build produce: a migration is
--   applied in the same batch as the schema step, so it cannot observe
--   them. Those assertions live in
--   supabase/manual-sql/20261209124000_post_quota_verify.sql, which the
--   operator runs after the index build. This split is the resolution of
--   Appendix A r4805463468.
--
-- It only asserts. It writes nothing and changes nothing.
-- ============================================================================

SET lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- 1. The four server-owned columns
-- ---------------------------------------------------------------------------
DO $columns$
DECLARE
  v_missing text;
BEGIN
  SELECT string_agg(t, ', ') INTO v_missing
    FROM (
      SELECT 'reservation_at timestamptz' AS t
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relname = 'posts' AND n.nspname = 'public'
             AND a.attname = 'reservation_at'
             AND format_type(a.atttypid, a.atttypmod) = 'timestamp with time zone')
      UNION ALL
      SELECT 'tiktok_reserved_account_ids uuid[]'
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relname = 'posts' AND n.nspname = 'public'
             AND a.attname = 'tiktok_reserved_account_ids'
             AND format_type(a.atttypid, a.atttypmod) = 'uuid[]')
      UNION ALL
      SELECT 'retry_request_at timestamptz'
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relname = 'posts' AND n.nspname = 'public'
             AND a.attname = 'retry_request_at'
             AND format_type(a.atttypid, a.atttypmod) = 'timestamp with time zone')
      UNION ALL
      SELECT 'reservation_rule_version smallint'
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relname = 'posts' AND n.nspname = 'public'
             AND a.attname = 'reservation_rule_version'
             AND format_type(a.atttypid, a.atttypmod) = 'smallint')
    ) s;

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'post-quota verification: the columns are missing: %', v_missing;
  END IF;
END
$columns$;

-- ---------------------------------------------------------------------------
-- 2. The creation-date check is installed and still NOT VALID
-- ---------------------------------------------------------------------------
DO $constraint$
DECLARE
  v_validated boolean;
BEGIN
  SELECT c.convalidated INTO v_validated
    FROM pg_constraint c
   WHERE c.conrelid = 'public.posts'::regclass
     AND c.conname = 'posts_created_at_not_null';

  IF v_validated IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: posts_created_at_not_null is missing';
  END IF;

  IF v_validated THEN
    RAISE EXCEPTION 'post-quota verification: posts_created_at_not_null is already validated -- the validation step ran before the backfill';
  END IF;
END
$constraint$;

-- ---------------------------------------------------------------------------
-- 3. The partner key is deferrable
-- ---------------------------------------------------------------------------
DO $fk$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.partner_api_posts'::regclass
     AND c.contype = 'f'
     AND c.conkey = ARRAY[
       (SELECT attnum FROM pg_attribute
         WHERE attrelid = 'public.partner_api_posts'::regclass AND attname = 'post_id')];

  IF v_def IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: the partner binding foreign key is missing';
  END IF;

  IF v_def NOT ILIKE '%deferrable%' THEN
    RAISE EXCEPTION 'post-quota verification: the partner binding foreign key is not deferrable: %', v_def;
  END IF;
END
$fk$;

-- ---------------------------------------------------------------------------
-- 4. The two settings rows are INERT
-- ---------------------------------------------------------------------------
DO $settings$
DECLARE
  v_rollout jsonb;
  v_cap     jsonb;
BEGIN
  SELECT value INTO v_rollout FROM public.app_settings WHERE key = 'post_quota_rollout';
  SELECT value INTO v_cap     FROM public.app_settings WHERE key = 'tiktok_daily_post_cap';

  IF v_rollout IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: the setting post_quota_rollout is missing';
  END IF;

  IF v_rollout ->> 'mode' IS DISTINCT FROM 'creation_date'
     OR COALESCE(v_rollout -> 'public_guard' = 'true'::jsonb, false) THEN
    RAISE EXCEPTION 'post-quota verification: PR 1 ships inert, but post_quota_rollout is %', v_rollout;
  END IF;

  IF v_cap IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: the setting tiktok_daily_post_cap is missing';
  END IF;

  IF COALESCE(v_cap -> 'enabled' = 'true'::jsonb, false) THEN
    RAISE EXCEPTION 'post-quota verification: PR 1 ships inert, but tiktok_daily_post_cap is %', v_cap;
  END IF;
END
$settings$;

-- ---------------------------------------------------------------------------
-- 5. The functions: search path, security, and the ACLs
-- ---------------------------------------------------------------------------
DO $functions$
DECLARE
  v_bad text;
BEGIN
  -- Every new function pins its search path.
  SELECT string_agg(format('%s (%s)', p.proname, p.proconfig::text), ', ') INTO v_bad
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace
     AND p.proname IN ('post_quota_mode', 'post_public_guard_enabled',
                        'post_tiktok_daily_cap_setting', 'post_quota_timezone',
                        'post_tiktok_targets', 'post_plan_name',
                        'post_legacy_reservation', 'post_quota_usage',
                        'post_quota_usage_creation_date', 'post_tiktok_daily_usage',
                        'post_quota_next_local_midnight', 'post_quota_check_service',
                        'post_quota_check_self', 'post_quota_status',
                        'admin_post_quota_usage', 'post_admit_retry_targets',
                        'post_repair_reservation', 'claim_post_processing',
                        'posts_guard_public_write', 'posts_compute_reservation',
                        'posts_admit_reservations')
     AND NOT ('search_path=public, pg_temp' = ANY (p.proconfig));

  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'post-quota verification: these functions do not pin search_path=public, pg_temp: %', v_bad;
  END IF;

  -- The definer functions are definer; the guard is an invoker, because
  -- current_user is the only way to tell a browser write from a server one.
  -- prosecdef is true for SECURITY DEFINER.
  IF (SELECT prosecdef FROM pg_proc
        WHERE oid = 'public.posts_guard_public_write()'::regprocedure) THEN
    RAISE EXCEPTION 'post-quota verification: the guard must be SECURITY INVOKER';
  END IF;

  IF NOT (SELECT prosecdef FROM pg_proc
           WHERE oid = 'public.posts_compute_reservation()'::regprocedure)
     OR NOT (SELECT prosecdef FROM pg_proc
              WHERE oid = 'public.posts_admit_reservations()'::regprocedure)
     OR NOT (SELECT prosecdef FROM pg_proc
              WHERE oid = 'public.post_legacy_reservation(posts)'::regprocedure) THEN
    RAISE EXCEPTION 'post-quota verification: the compute, admission and classification functions must be SECURITY DEFINER';
  END IF;

  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.can_create_post(uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'post-quota verification: can_create_post must be SECURITY INVOKER';
  END IF;

  -- The ACLs: the browser may not reach the helpers of the plan quota.
  IF has_function_privilege('anon', 'public.can_create_post(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.post_quota_status(timestamptz, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.post_quota_check_service(uuid, timestamptz, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.post_quota_check_self(timestamptz, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.admin_post_quota_usage(uuid[])', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.post_quota_check_service(uuid, timestamptz, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.post_admit_retry_targets(uuid, uuid, uuid[])', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.post_legacy_reservation(posts)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-quota verification: a browser role may execute a helper it must not reach';
  END IF;

  -- The browser may reach exactly the two words and the self answers.
  IF NOT has_function_privilege('anon', 'public.post_quota_mode()', 'EXECUTE')
     OR NOT has_function_privilege('anon', 'public.post_public_guard_enabled()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.post_quota_check_self(timestamptz, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.post_quota_status(timestamptz, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-quota verification: a helper the browser needs is not reachable';
  END IF;
END
$functions$;

-- ---------------------------------------------------------------------------
-- 6. The triggers and their firing order
-- ---------------------------------------------------------------------------
DO $triggers$
DECLARE
  v_missing text;
  v_names  text[];
  v_before_names text[];
BEGIN
  SELECT string_agg(t, ', ') INTO v_missing
    FROM (
      SELECT 'trg_posts_a_guard_public_write' AS t
        WHERE NOT EXISTS (SELECT 1 FROM pg_trigger
                           WHERE tgrelid = 'public.posts'::regclass
                             AND tgname = 'trg_posts_a_guard_public_write')
      UNION ALL
      SELECT 'trg_zzz_posts_compute_reservation'
        WHERE NOT EXISTS (SELECT 1 FROM pg_trigger
                           WHERE tgrelid = 'public.posts'::regclass
                             AND tgname = 'trg_zzz_posts_compute_reservation')
      UNION ALL
      SELECT 'trg_posts_admit_insert'
        WHERE NOT EXISTS (SELECT 1 FROM pg_trigger
                           WHERE tgrelid = 'public.posts'::regclass
                             AND tgname = 'trg_posts_admit_insert')
      UNION ALL
      SELECT 'trg_posts_admit_update'
        WHERE NOT EXISTS (SELECT 1 FROM pg_trigger
                           WHERE tgrelid = 'public.posts'::regclass
                             AND tgname = 'trg_posts_admit_update')
    ) s;

  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'post-quota verification: the triggers of PR 1 are missing: %', v_missing;
  END IF;

  -- The firing order. Postgres fires same-kind triggers in alphabetical name
  -- order, so the names carry the order:
  --   the legacy quota rule first, so it keeps counting the creation date it
  --   was given; then the guard, which pins the server-owned fields; then the
  --   drop and the pin of the existing triggers; then the compute trigger,
  --   which must see the result of all of them.
  SELECT array_agg(tgname ORDER BY tgname) INTO v_names
    FROM pg_trigger
   WHERE tgrelid = 'public.posts'::regclass
     AND NOT tgisinternal;

  IF array_position(v_names, 'trg_enforce_post_quota_on_insert')
       > array_position(v_names, 'trg_posts_a_guard_public_write') THEN
    RAISE EXCEPTION 'post-quota verification: the legacy quota trigger must fire before the guard';
  END IF;

  IF array_position(v_names, 'trg_posts_a_guard_public_write')
       > array_position(v_names, 'trg_posts_drop_request_on_reschedule') THEN
    RAISE EXCEPTION 'post-quota verification: the guard must fire before the request drop';
  END IF;

  IF array_position(v_names, 'trg_posts_drop_request_on_reschedule')
       > array_position(v_names, 'trg_posts_pin_publish_requested_at') THEN
    RAISE EXCEPTION 'post-quota verification: the request drop must fire before the request pin';
  END IF;

  IF array_position(v_names, 'trg_posts_pin_publish_requested_at')
       > array_position(v_names, 'trg_zzz_posts_compute_reservation') THEN
    RAISE EXCEPTION 'post-quota verification: the request pin must fire before the compute trigger';
  END IF;

  -- The compute trigger is the LAST BEFORE ROW trigger on posts, and not only
  -- among the triggers of PR 1: the review guard of the TikTok lifecycle sorts
  -- between them, and the compute trigger has to see the result of every other
  -- BEFORE ROW trigger. Postgres fires same-kind triggers in name order, so the
  -- name carries the order.
  SELECT array_agg(tgname ORDER BY tgname) INTO v_before_names
    FROM pg_trigger
   WHERE tgrelid = 'public.posts'::regclass
     AND NOT tgisinternal
     AND (tgtype & 3) = 3;

  IF v_before_names IS NULL
     OR v_before_names[cardinality(v_before_names)] <> 'trg_zzz_posts_compute_reservation' THEN
    RAISE EXCEPTION 'post-quota verification: the compute trigger must be the last BEFORE ROW trigger on posts, found: %',
      v_before_names;
  END IF;
END
$triggers$;

-- ---------------------------------------------------------------------------
-- 7. The retry additions table is service role only
-- ---------------------------------------------------------------------------
DO $additions$
DECLARE
  v_rls boolean;
BEGIN
  SELECT c.relrowsecurity INTO v_rls
    FROM pg_class c
   WHERE c.relname = 'post_tiktok_retry_additions'
     AND c.relnamespace = 'public'::regnamespace;

  IF v_rls IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: post_tiktok_retry_additions is missing';
  END IF;

  IF NOT v_rls THEN
    RAISE EXCEPTION 'post-quota verification: post_tiktok_retry_additions must have row level security on';
  END IF;

  IF has_table_privilege('anon', 'public.post_tiktok_retry_additions', 'SELECT')
     OR has_table_privilege('authenticated', 'public.post_tiktok_retry_additions', 'SELECT') THEN
    RAISE EXCEPTION 'post-quota verification: a browser role may read post_tiktok_retry_additions';
  END IF;
END
$additions$;

-- ---------------------------------------------------------------------------
-- 8. The mode-gated review submission (Appendix A r4805463394)
-- ---------------------------------------------------------------------------
-- The function is the baseline one with a mode-aware schedule validation, so
-- its shape and its access are the baseline ones: an invoker function that
-- only the server may call.
DO $review_submit$
DECLARE
  v_oid oid;
BEGIN
  v_oid := 'public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)'::regprocedure;

  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    RAISE EXCEPTION 'post-quota verification: tiktok_review_submit must be SECURITY INVOKER';
  END IF;

  IF NOT EXISTS (SELECT 1
                    FROM pg_proc p, unnest(p.proconfig) AS c
                   WHERE p.oid = v_oid
                     AND c = 'search_path=public, pg_temp') THEN
    RAISE EXCEPTION 'post-quota verification: tiktok_review_submit must pin search_path=public, pg_temp';
  END IF;

  -- A browser may not call it: the review is written by the server.
  IF has_function_privilege('anon', 'public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-quota verification: a browser role may execute tiktok_review_submit';
  END IF;

  IF NOT has_function_privilege('service_role', 'public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-quota verification: the server may not execute tiktok_review_submit';
  END IF;
END
$review_submit$;

-- ---------------------------------------------------------------------------
-- 9. The browser writes to platform_posts are closed (Appendix A r4805463481)
-- ---------------------------------------------------------------------------
DO $platform_posts$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'public'
                AND tablename = 'platform_posts'
                AND policyname IN ('Users can insert own platform posts',
                                   'Users can update own platform posts')) THEN
    RAISE EXCEPTION 'post-quota verification: the browser write policies of platform_posts are still installed';
  END IF;

  IF has_table_privilege('anon', 'public.platform_posts', 'INSERT')
     OR has_table_privilege('anon', 'public.platform_posts', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.platform_posts', 'INSERT')
     OR has_table_privilege('authenticated', 'public.platform_posts', 'UPDATE') THEN
    RAISE EXCEPTION 'post-quota verification: a browser role may write platform_posts';
  END IF;

  -- The read and the delete stay: a browser may see its own publications and
  -- may remove the rows it no longer needs.
  IF NOT has_table_privilege('authenticated', 'public.platform_posts', 'SELECT')
     OR NOT has_table_privilege('authenticated', 'public.platform_posts', 'DELETE') THEN
    RAISE EXCEPTION 'post-quota verification: a browser role may not read or delete platform_posts any more';
  END IF;
END
$platform_posts$;

-- ---------------------------------------------------------------------------
-- 10. The counting functions take the exclusion argument
-- ---------------------------------------------------------------------------
DO $usage$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc
                  WHERE oid = 'public.post_quota_usage(uuid, date, text, uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'post-quota verification: post_quota_usage(uuid, date, text, uuid) is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_proc
                  WHERE oid = 'public.post_tiktok_daily_usage(uuid, uuid, date, uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'post-quota verification: post_tiktok_daily_usage(uuid, uuid, date, uuid) is missing';
  END IF;

  -- The three-argument forms are gone: a fourth argument with a default would
  -- make every three-argument call ambiguous.
  IF EXISTS (SELECT 1 FROM pg_proc
              WHERE pronamespace = 'public'::regnamespace
                AND proname = 'post_quota_usage' AND pronargs = 3) THEN
    RAISE EXCEPTION 'post-quota verification: the three-argument form of post_quota_usage is still installed';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_proc
              WHERE pronamespace = 'public'::regnamespace
                AND proname = 'post_tiktok_daily_usage' AND pronargs = 3) THEN
    RAISE EXCEPTION 'post-quota verification: the three-argument form of post_tiktok_daily_usage is still installed';
  END IF;
END
$usage$;

NOTIFY pgrst, 'reload schema';
