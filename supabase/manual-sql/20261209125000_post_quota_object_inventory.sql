-- ============================================================================
-- Post quota by publish date -- the OBJECT INVENTORY of PR 1 (section 8).
--
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 8 (rollback and the complete object inventory).
--
-- Purpose: print every object PR 1 touches, with its definition, its comment
--          and its ACL, and a digest of the whole set. The down script is
--          generated from this inventory and is checked against it (test 57):
--          the digest taken before PR 1 and the digest taken after the down
--          script must be the same.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: nothing to roll back; the script only reads.
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- HOW TO USE IT (the rehearsal of test 57)
--   1. BEFORE PR 1:  run this script on the database and keep the output.
--      The digest of the "before" section is the reference.
--   2. AFTER PR 1 and AFTER the down script: run it again. The digest of the
--      "before" section must be the reference digest again.
--
--   The digest covers only the objects PR 1 touches, so an unrelated
--   migration that runs in between cannot change it.
--
-- WHAT THE DIGEST COVERS (every object PR 1 adds, changes or drops)
--   * the four server-owned columns of public.posts
--   * the constraints of public.posts
--   * the triggers of public.posts
--   * the functions PR 1 adds or changes, with their body, their comment and
--     their ACL
--   * the table of the retry additions and the index of the count
--   * the two settings rows of the rollout
--   * the constraints of public.partner_api_posts (the key is made deferrable
--     by PR 1 and not deferrable again by the down script)
--   * the RLS policies and the table privileges of public.platform_posts (the
--     browser writes are closed by PR 1 and opened again by the down script)
-- ============================================================================

-- ---------------------------------------------------------------------------
-- The digest of the objects PR 1 touches
-- ---------------------------------------------------------------------------
SELECT md5(string_agg(line, E'\n' ORDER BY line)) AS post_quota_inventory_digest
  FROM (
    -- the columns
    SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) AS line
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relname = 'posts'
       AND c.relnamespace = 'public'::regnamespace
       AND a.attname IN ('reservation_at', 'tiktok_reserved_account_ids',
                         'retry_request_at', 'reservation_rule_version')
       AND NOT a.attisdropped
    UNION ALL
    -- the constraints of posts
    SELECT 'constraint ' || c.conname || ' ' || pg_get_constraintdef(c.oid) AS line
      FROM pg_constraint c
     WHERE c.conrelid = 'public.posts'::regclass
    UNION ALL
    -- the constraints of the partner binding table: PR 1 makes the key
    -- deferrable, and the down script makes it not deferrable again
    SELECT 'partner constraint ' || c.conname || ' ' || c.convalidated::text || ' ' || pg_get_constraintdef(c.oid) AS line
      FROM pg_constraint c
     WHERE c.conrelid = 'public.partner_api_posts'::regclass
    UNION ALL
    -- the triggers of posts
    SELECT 'trigger ' || t.tgname || ' ' || pg_get_triggerdef(t.oid) AS line
      FROM pg_trigger t
     WHERE t.tgrelid = 'public.posts'::regclass
       AND NOT t.tgisinternal
    UNION ALL
    -- the functions PR 1 adds or changes, with their comment
    SELECT 'function ' || p.oid::regprocedure::text || ' ' || pg_get_functiondef(p.oid)
             || ' comment=' || coalesce(obj_description(p.oid, 'pg_proc'), '') AS line
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname IN ('post_quota_mode', 'post_public_guard_enabled',
                          'post_tiktok_daily_cap_setting', 'post_quota_timezone',
                          'post_tiktok_targets', 'post_plan_name',
                          'post_legacy_reservation', 'post_quota_usage',
                          'post_quota_usage_creation_date', 'post_tiktok_daily_usage',
                          'post_quota_next_local_midnight', 'post_quota_check_service',
                          'post_quota_check_self', 'post_quota_status',
                          'admin_post_quota_usage', 'post_admit_retry_targets',
                          'post_repair_reservation', 'claim_post_processing',
                          'posts_guard_public_write', 'posts_compute_reservation',
                          'posts_admit_reservations',
                          'can_create_post', 'enforce_post_quota_on_insert',
                          'partner_create_post', 'request_post_retry',
                          'request_immediate_publish', 'posts_drop_request_on_reschedule',
                          'publish_request_is_retry', 'claim_post_action_processing',
                          'tiktok_review_submit'))
    UNION ALL
    -- the ACLs of the functions PR 1 adds or changes
    SELECT 'acl ' || p.oid::regprocedure::text || ' ' || a.grantee::regrole::text || ' ' || a.privilege_type AS line
      FROM pg_proc p
      JOIN aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a ON true
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname IN ('post_quota_mode', 'post_public_guard_enabled',
                          'post_tiktok_daily_cap_setting', 'post_quota_timezone',
                          'post_tiktok_targets', 'post_plan_name',
                          'post_legacy_reservation', 'post_quota_usage',
                          'post_quota_usage_creation_date', 'post_tiktok_daily_usage',
                          'post_quota_next_local_midnight', 'post_quota_check_service',
                          'post_quota_check_self', 'post_quota_status',
                          'admin_post_quota_usage', 'post_admit_retry_targets',
                          'post_repair_reservation', 'claim_post_processing',
                          'posts_guard_public_write', 'posts_compute_reservation',
                          'posts_admit_reservations',
                          'can_create_post', 'enforce_post_quota_on_insert',
                          'partner_create_post', 'request_post_retry',
                          'request_immediate_publish', 'posts_drop_request_on_reschedule',
                          'publish_request_is_retry', 'claim_post_action_processing',
                          'tiktok_review_submit'))
    UNION ALL
    -- the table and the index
    SELECT 'table ' || c.relname || ' ' || c.relrowsecurity::text
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relname IN ('post_tiktok_retry_additions', 'idx_posts_user_reservation')
    UNION ALL
    -- the RLS policies of platform_posts: PR 1 closes the browser writes and
    -- the down script opens them again
    SELECT 'policy ' || pol.polname || ' ' || pol.polcmd::text AS line
      FROM pg_policy pol
     WHERE pol.polrelid = 'public.platform_posts'::regclass
    UNION ALL
    -- the table privileges of platform_posts
    SELECT 'table acl ' || c.relname || ' ' || a.grantee::regrole::text || ' ' || a.privilege_type AS line
      FROM pg_class c
      JOIN aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a ON true
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relname = 'platform_posts'
    UNION ALL
    -- the settings rows
    SELECT 'setting ' || s.key || ' ' || s.value::text
      FROM public.app_settings s
     WHERE s.key IN ('post_quota_rollout', 'tiktok_daily_post_cap')
  ) s;

-- ---------------------------------------------------------------------------
-- The objects of PR 1, in full
-- ---------------------------------------------------------------------------
\echo '--- the triggers on public.posts, in firing order'
SELECT t.tgname,
       CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END AS when_,
       CASE WHEN t.tgtype & 1 = 1 THEN 'ROW' ELSE 'STATEMENT' END AS level,
       pg_get_triggerdef(t.oid) AS definition
  FROM pg_trigger t
 WHERE t.tgrelid = 'public.posts'::regclass
   AND NOT t.tgisinternal
 ORDER BY t.tgname;

\echo '--- the functions of PR 1, with their security and their search path'
SELECT p.oid::regprocedure::text AS function,
       CASE WHEN p.prosecdef THEN 'DEFINER' ELSE 'INVOKER' END AS security,
       p.proconfig::text AS proconfig,
       p.provolatile AS volatility,
       coalesce(obj_description(p.oid, 'pg_proc'), '') AS comment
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
                     'posts_admit_reservations',
                     'can_create_post', 'enforce_post_quota_on_insert',
                     'partner_create_post', 'request_post_retry',
                     'request_immediate_publish', 'posts_drop_request_on_reschedule',
                     'publish_request_is_retry', 'claim_post_action_processing',
                     'tiktok_review_submit')
 ORDER BY p.proname, p.oid::regprocedure::text;

\echo '--- the ACLs of the functions of PR 1'
SELECT p.oid::regprocedure::text AS function,
       a.grantee::regrole::text AS role,
       a.privilege_type AS privilege,
       a.is_grantable AS grantable
  FROM pg_proc p
  JOIN aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a ON true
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
                     'posts_admit_reservations',
                     'can_create_post', 'enforce_post_quota_on_insert',
                     'partner_create_post', 'request_post_retry',
                     'request_immediate_publish', 'posts_drop_request_on_reschedule',
                     'publish_request_is_retry', 'claim_post_action_processing',
                     'tiktok_review_submit')
 ORDER BY p.proname, a.grantee::regrole::text, a.privilege_type;

\echo '--- the table, the index, the columns and the constraints of PR 1'
SELECT 'column' AS kind, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS detail
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
 WHERE c.relname = 'posts' AND c.relnamespace = 'public'::regnamespace
   AND a.attname IN ('reservation_at', 'tiktok_reserved_account_ids',
                     'retry_request_at', 'reservation_rule_version')
   AND NOT a.attisdropped
UNION ALL
SELECT 'constraint', c.conname, pg_get_constraintdef(c.oid)
  FROM pg_constraint c
 WHERE c.conrelid = 'public.posts'::regclass
UNION ALL
SELECT 'partner constraint', c.conname,
       c.convalidated::text || ' ' || pg_get_constraintdef(c.oid)
  FROM pg_constraint c
 WHERE c.conrelid = 'public.partner_api_posts'::regclass
UNION ALL
SELECT 'table', c.relname, 'rls ' || c.relrowsecurity::text
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relname = 'post_tiktok_retry_additions'
UNION ALL
SELECT 'index', c.relname, pg_get_indexdef(i.indexrelid)
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relname = 'idx_posts_user_reservation'
 ORDER BY kind, name;

\echo '--- the RLS policies and the table privileges of platform_posts'
SELECT pol.polname AS policy, pol.polcmd::text AS command
  FROM pg_policy pol
 WHERE pol.polrelid = 'public.platform_posts'::regclass
 ORDER BY pol.polname;

SELECT c.relname AS table_, a.grantee::regrole::text AS role, a.privilege_type AS privilege
  FROM pg_class c
  JOIN aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a ON true
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relname = 'platform_posts'
 ORDER BY a.grantee::regrole::text, a.privilege_type;

\echo '--- the settings rows of PR 1'
SELECT key, value, description FROM public.app_settings
 WHERE key IN ('post_quota_rollout', 'tiktok_daily_post_cap')
 ORDER BY key;
