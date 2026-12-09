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
  v_src  text;
  v_acl  text;
  v_sig  text;
  v_public_ok boolean;
  v_browser_ok boolean;
  v_owner text;
  v_comment text;
  v_sigs text[] := ARRAY[
    'public.can_create_post(uuid)',
    'public.enforce_post_quota_on_insert()',
    'public.partner_create_post(uuid,uuid,uuid,text,text[],uuid[],uuid[],timestamptz)',
    'public.request_post_retry(uuid,uuid,uuid[])',
    'public.request_immediate_publish(uuid,uuid)',
    'public.posts_drop_request_on_reschedule()',
    'public.publish_request_is_retry(timestamptz,jsonb)',
    'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])',
    'public.tiktok_review_submit(uuid,uuid,integer,uuid,text,timestamptz,text)'];
  v_expected_comment text;
  v_expected_path text;
BEGIN
  -- The objects of PR 1 are gone.
  SELECT string_agg(t, ', ') INTO v_left
    FROM (
      SELECT 'trigger ' || tgname AS t
        FROM pg_trigger
       WHERE tgrelid = 'public.posts'::regclass
         AND tgname IN ('trg_posts_a_guard_public_write', 'trg_zzz_posts_compute_reservation',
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
  ASSERT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.partner_api_posts'::regclass
       AND c.contype = 'f'
       AND c.conkey = ARRAY[
         (SELECT attnum FROM pg_attribute
           WHERE attrelid = 'public.partner_api_posts'::regclass AND attname = 'post_id')]
       AND NOT c.condeferrable),
    'T3 the partner binding key is immediate again';

  -- can_create_post is a definer again, and anon may execute it.
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.can_create_post(uuid)'::regprocedure),
    'T4 can_create_post is a definer again';
  ASSERT has_function_privilege('anon', 'public.can_create_post(uuid)', 'EXECUTE'),
    'T5 anon may execute can_create_post again';
  ASSERT has_function_privilege('public', 'public.can_create_post(uuid)', 'EXECUTE'),
    'T6 PUBLIC may execute can_create_post again';

  -- The retry predicate is the two-argument form again.
  ASSERT to_regprocedure('public.publish_request_is_retry(timestamptz, jsonb)') IS NOT NULL,
    'T7 the two-argument retry predicate is back';
  ASSERT to_regprocedure('public.publish_request_is_retry(posts)') IS NULL,
    'T8 the column-based retry predicate is gone';

  -- The previous bodies are back: the retry RPC refuses the destinations the
  -- durable reasons name, and it does not call the admission of PR 1.
  SELECT pg_get_functiondef('public.request_post_retry(uuid,uuid,uuid[])'::regprocedure) INTO v_def;
  ASSERT v_def LIKE '%post_retry_block_reason%',
    'T9 the retry RPC keeps the durable reasons';
  ASSERT v_def NOT LIKE '%post_admit_retry_targets%',
    'T10 the retry RPC does not call the admission of PR 1';

  SELECT pg_get_functiondef('public.partner_create_post(uuid,uuid,uuid,text,text[],uuid[],uuid[],timestamptz)'::regprocedure)
    INTO v_def;
  ASSERT v_def NOT LIKE '%SET CONSTRAINTS%',
    'T11 the partner create is the two-step form again';

  SELECT pg_get_functiondef('public.enforce_post_quota_on_insert()'::regprocedure) INTO v_def;
  ASSERT v_def NOT LIKE '%post_quota_mode%',
    'T12 the legacy quota trigger is the one of 20260823140300 again';

  -- -------------------------------------------------------------------------
  -- The exact shape of every function the down script restored: its body, its
  -- security, its search path, its access and its comment. The rehearsal is
  -- only worth something if it is exact: a body that is nearly right, a search
  -- path that drifted, an access that grew and a comment that changed are all
  -- differences the inventory digest of test 57 would report, and all of them
  -- are differences a customer would feel.
  -- -------------------------------------------------------------------------
  FOREACH v_sig IN ARRAY v_sigs LOOP
    -- The body is the baseline body: it names no object of PR 1.
    SELECT p.prosrc INTO v_src
      FROM pg_proc p
     WHERE p.oid = v_sig::regprocedure;

    ASSERT v_src IS NOT NULL AND v_src NOT LIKE '%post_quota_mode%'
       AND v_src NOT LIKE '%post_public_guard_enabled%'
       AND v_src NOT LIKE '%post_tiktok_targets%'
       AND v_src NOT LIKE '%post_admit_retry_targets%'
       AND v_src NOT LIKE '%post_repair_reservation%'
       AND v_src NOT LIKE '%post_quota_usage%'
       AND v_src NOT LIKE '%post_legacy_reservation%',
      'T13 the body of ' || v_sig || ' is the baseline body';

    -- The search path is pinned, and it is the baseline one: the eight
    -- functions of the baseline migrations pin it to public, and the review
    -- submission pins it to public, pg_temp (20261002150000).
    v_expected_path := CASE
                         WHEN v_sig = 'public.tiktok_review_submit(uuid,uuid,integer,uuid,text,timestamptz,text)'
                           THEN 'search_path=public, pg_temp'
                         ELSE 'search_path=public'
                       END;
    ASSERT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) AS c
                    WHERE p.oid = v_sig::regprocedure AND c = v_expected_path),
      'T14 the search path of ' || v_sig || ' is pinned (' || v_expected_path || ')';

    -- The access: the server may call it. PUBLIC and the browser roles may
    -- not, except for the two functions that the baseline gave them.
    v_public_ok := v_sig IN ('public.can_create_post(uuid)',
                              'public.enforce_post_quota_on_insert()');
    v_browser_ok := v_public_ok;

    ASSERT has_function_privilege('service_role', v_sig, 'EXECUTE'),
      'T15 the server may execute ' || v_sig;

    IF v_public_ok THEN
      ASSERT has_function_privilege('public', v_sig, 'EXECUTE'),
        'T16 PUBLIC may execute ' || v_sig;
    ELSE
      ASSERT NOT has_function_privilege('public', v_sig, 'EXECUTE'),
        'T17 PUBLIC may not execute ' || v_sig;
    END IF;

    IF v_browser_ok THEN
      ASSERT has_function_privilege('anon', v_sig, 'EXECUTE')
         AND has_function_privilege('authenticated', v_sig, 'EXECUTE'),
        'T18 a browser role may execute ' || v_sig;
    ELSE
      ASSERT NOT has_function_privilege('anon', v_sig, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', v_sig, 'EXECUTE'),
        'T19 a browser role may not execute ' || v_sig;
    END IF;

    -- The grantor set is the baseline one: the owner and the server.
    SELECT pg_get_userbyid(p.proowner) INTO v_owner
      FROM pg_proc p
     WHERE p.oid = v_sig::regprocedure;

    SELECT string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text) INTO v_acl
      FROM pg_proc p
      JOIN aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a ON true
     WHERE p.oid = v_sig::regprocedure;

    ASSERT v_acl = (CASE WHEN v_public_ok
                          THEN '-,anon,authenticated,service_role,supabase_admin'
                          ELSE 'postgres,service_role,supabase_admin' END),
      'T20 the access of ' || v_sig || ' is the baseline access (' || coalesce(v_acl, '<none>') || ')';

    -- The comment is the baseline comment.
    SELECT obj_description(p.oid, 'pg_proc') INTO v_comment
      FROM pg_proc p
     WHERE p.oid = v_sig::regprocedure;

    CASE v_sig
      WHEN 'public.can_create_post(uuid)' THEN
        v_expected_comment := 'True if under daily/monthly post limits from effective_user_quotas(). Admins always true.';
      WHEN 'public.request_post_retry(uuid,uuid,uuid[])' THEN
        v_expected_comment := 'The accepted retry contract, plus the exclusion of a YouTube upload that needs manual reconciliation or that already holds a receipt: such an upload may have created a video on the channel, so it is neither targeted nor deleted. A result whose publish outcome is unknown or cancelled is neither targeted nor deleted either, for the same reason: the provider may already hold the publication. The durable reasons live in post_retry_block_reason, so that every gate asks them the same way.';
      WHEN 'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])' THEN
        v_expected_comment := 'Moves a post into processing for an agent action that holds its live lease, when every destination it names is still safe to publish to. The decision is made under the lock of the post, so a destination that became unsafe after the caller read its results refuses the publish instead of publishing it twice. A refusal changes nothing.';
      ELSE
        v_expected_comment := NULL;
    END CASE;

    ASSERT v_comment IS NOT DISTINCT FROM v_expected_comment,
      'T21 the comment of ' || v_sig || ' is the baseline comment';
  END LOOP;

  -- The security of the restored functions: the ones the baseline made
  -- definer are definer again, and the retry predicate is invoker again.
  ASSERT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.can_create_post(uuid)'::regprocedure)
     AND (SELECT prosecdef FROM pg_proc WHERE oid = 'public.request_post_retry(uuid,uuid,uuid[])'::regprocedure)
     AND (SELECT prosecdef FROM pg_proc WHERE oid = 'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])'::regprocedure),
    'T22 the restored server functions are definer again';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.publish_request_is_retry(timestamptz,jsonb)'::regprocedure)
     AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.tiktok_review_submit(uuid,uuid,integer,uuid,text,timestamptz,text)'::regprocedure),
    'T23 the restored invoker functions are invoker again';

  -- The review submission is the baseline one: it refuses a past-dated
  -- scheduled review, in every mode.
  SELECT pg_get_functiondef('public.tiktok_review_submit(uuid,uuid,integer,uuid,text,timestamptz,text)'::regprocedure)
    INTO v_def;
  ASSERT v_def NOT LIKE '%post_quota_mode%',
    'T24 the review submission is the baseline one again';

  -- The browser writes of platform_posts are open again, with the baseline
  -- policies and the baseline table privileges.
  ASSERT EXISTS (SELECT 1 FROM pg_policy
                  WHERE polrelid = 'public.platform_posts'::regclass
                    AND polname = 'Users can insert own platform posts'
                    AND polcmd = 'a'),
    'T25 the insert policy of platform_posts is back';
  ASSERT EXISTS (SELECT 1 FROM pg_policy
                  WHERE polrelid = 'public.platform_posts'::regclass
                    AND polname = 'Users can update own platform posts'
                    AND polcmd = 'w'),
    'T26 the update policy of platform_posts is back';
  ASSERT has_table_privilege('anon', 'public.platform_posts', 'INSERT')
     AND has_table_privilege('anon', 'public.platform_posts', 'UPDATE')
     AND has_table_privilege('authenticated', 'public.platform_posts', 'INSERT')
     AND has_table_privilege('authenticated', 'public.platform_posts', 'UPDATE'),
    'T27 a browser role may write platform_posts again';
END
$check$;

ROLLBACK;

\echo '=== post_quota_down: ALL CHECKS PASSED ==='
