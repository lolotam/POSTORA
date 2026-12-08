-- Post quota by publish date -- the rehearsal of the down script (test 57).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 8 (the rollback and the object inventory), test 57.
--
-- The down script is run against a database that has PR 1, and the state it
-- leaves behind is compared with the state before PR 1. The whole rehearsal
-- runs inside one transaction and is rolled back at the end, so the harness
-- database keeps PR 1 for the suites that follow.
--
-- The script is included with \ir, so the file that is rehearsed is the file
-- that ships, and not a copy of it.
BEGIN;

\ir ../manual-sql/20261209123000_post_quota_down.sql

DO $check$
DECLARE
  v_left text;
  v_def  text;
BEGIN
  -- The objects of PR 1 are gone.
  SELECT string_agg(t, ', ') INTO v_left
    FROM (
      SELECT 'trigger ' || tgname AS t
        FROM pg_trigger
       WHERE tgrelid = 'public.posts'::regclass
         AND tgname IN ('trg_posts_a_guard_public_write', 'trg_posts_z_compute_reservation',
                        'trg_posts_admit_insert', 'trg_posts_admit_update')
      UNION ALL
      SELECT 'column ' || attname
        FROM pg_attribute
       WHERE attrelid = 'public.posts'::regclass
         AND attname IN ('reservation_at', 'tiktok_reserved_account_ids',
                         'retry_request_at', 'reservation_rule_version')
         AND NOT attisdropped
      UNION ALL
      SELECT 'function ' || p.proname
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
      UNION ALL
      SELECT 'table post_tiktok_retry_additions'
        FROM pg_class c
       WHERE c.relname = 'post_tiktok_retry_additions'
         AND c.relnamespace = 'public'::regnamespace
      UNION ALL
      SELECT 'index idx_posts_user_reservation'
        FROM pg_class c
       WHERE c.relname = 'idx_posts_user_reservation'
         AND c.relnamespace = 'public'::regnamespace
      UNION ALL
      SELECT 'setting ' || key
        FROM public.app_settings
       WHERE key IN ('post_quota_rollout', 'tiktok_daily_post_cap')
    ) s;

  ASSERT v_left IS NULL,
    'T1 the down script removed every object of PR 1';

  -- The creation-date constraint is gone.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.posts'::regclass AND conname = 'posts_created_at_not_null'),
    'T2 the creation-date constraint is gone';

  -- The partner key is not deferrable again.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.partner_api_posts'::regclass
       AND c.contype = 'f'
       AND pg_get_constraintdef(c.oid) ILIKE '%deferrable%'),
    'T3 the partner binding key is immediate again';

  -- can_create_post is a definer again, and anon may execute it.
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.can_create_post(uuid)'::regprocedure),
    'T4 can_create_post is a definer again';
  ASSERT has_function_privilege('anon', 'public.can_create_post(uuid)', 'EXECUTE'),
    'T5 anon may execute can_create_post again';

  -- The retry predicate is the two-argument form again.
  ASSERT to_regprocedure('public.publish_request_is_retry(timestamptz, jsonb)') IS NOT NULL,
    'T6 the two-argument retry predicate is back';
  ASSERT to_regprocedure('public.publish_request_is_retry(posts)') IS NULL,
    'T7 the column-based retry predicate is gone';

  -- The previous bodies are back: the retry RPC refuses the destinations the
  -- durable reasons name, and it does not call the admission of PR 1.
  SELECT pg_get_functiondef('public.request_post_retry(uuid,uuid,uuid[])'::regprocedure) INTO v_def;
  ASSERT v_def LIKE '%post_retry_block_reason%',
    'T8 the retry RPC keeps the durable reasons';
  ASSERT v_def NOT LIKE '%post_admit_retry_targets%',
    'T9 the retry RPC does not call the admission of PR 1';

  SELECT pg_get_functiondef('public.partner_create_post(uuid,uuid,uuid,text,text[],uuid[],uuid[],timestamptz)'::regprocedure)
    INTO v_def;
  ASSERT v_def NOT LIKE '%SET CONSTRAINTS%',
    'T10 the partner create is the two-step form again';

  SELECT pg_get_functiondef('public.enforce_post_quota_on_insert()'::regprocedure) INTO v_def;
  ASSERT v_def NOT LIKE '%post_quota_mode%',
    'T11 the legacy quota trigger is the one of 20260823140300 again';
END
$check$;

ROLLBACK;

\echo '=== post_quota_down: ALL CHECKS PASSED ==='
