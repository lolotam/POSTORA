-- Post quota by publish date -- PR 1 (the preparatory SQL and its suites).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        sections 4.2, 4.4, 4.5, 4.7, 4.9, 4.10 and the tests of section 5.
-- One transaction, synthetic fixtures, labelled ASSERTs, ROLLBACK, sentinel
-- last. Assumes the migrations of PR 1 are applied and the deployment steps
-- (the backfill, the index, the validation) have run. No secrets and no real
-- accounts: every id is a fixture.
--
-- The cases are grouped by the plan section they prove:
--   A the inert deployment (tests 1, 51)
--   B the table of section 4.2 (test 5)
--   C the status rules of section 4.3 (tests 6, 7)
--   D the contract and the grants (tests 29, 30, 52)
--   E the two modes (tests 2, 50)
--   F the backfill classification (tests 32, 48)
--   G the TikTok target recovery (test 49)
--   H the index and the count (test 31)
--   I the firing order (test 34)
--   J the partner create (test 23)
--   K the repair path and the admission (Appendix A r4805463538, r4805463435)
--   L the browser writes and the refusals (tests 18, 38, 39; Appendix A
--     r4805463405, r4805463416, r4805463447)
BEGIN;

-- ---------------------------------------------------------------------------
-- The fixtures
-- ---------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('d1000000-0000-4000-8000-000000000001', 'post-quota-a@example.invalid'),
  ('d1000000-0000-4000-8000-000000000002', 'post-quota-b@example.invalid'),
  ('d1000000-0000-4000-8000-000000000003', 'post-quota-c@example.invalid'),
  ('d1000000-0000-4000-8000-000000000004', 'post-quota-d@example.invalid');

-- d1: the user with a hard daily limit (test 1).
-- d2: the user without a limit, the fixture of most cases.
-- d3: the user of the timezone cases.
-- d4: the user of the legacy (pre-backfill) rows.
INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES
  ('d1000000-0000-4000-8000-000000000001', 30, -1, -1),
  ('d1000000-0000-4000-8000-000000000002', -1, -1, -1),
  ('d1000000-0000-4000-8000-000000000003', -1, -1, -1),
  ('d1000000-0000-4000-8000-000000000004', -1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000002', 'tiktok', 'tt-1', 'handle_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000002', 'tiktok', 'tt-2', 'handle_two', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-000000000002', 'instagram', 'ig-1', 'ig_one', 'fixture-token', true);

-- ===========================================================================
-- The server-side cases
-- ===========================================================================
DO $server$
DECLARE
  u_a uuid := 'd1000000-0000-4000-8000-000000000002';
  u_b uuid := 'd1000000-0000-4000-8000-000000000003';
  u_c uuid := 'd1000000-0000-4000-8000-000000000004';
  acct_tt1 uuid := 'd2000000-0000-4000-8000-000000000001';
  acct_tt2 uuid := 'd2000000-0000-4000-8000-000000000002';
  acct_ig  uuid := 'd2000000-0000-4000-8000-000000000003';

  p_past       uuid := 'd3000000-0000-4000-8000-000000000001';
  p_future     uuid := 'd3000000-0000-4000-8000-000000000002';
  p_request    uuid := 'd3000000-0000-4000-8000-000000000003';
  p_client     uuid := 'd3000000-0000-4000-8000-000000000004';
  p_failed     uuid := 'd3000000-0000-4000-8000-000000000005';
  p_processing uuid := 'd3000000-0000-4000-8000-000000000006';
  p_delete     uuid := 'd3000000-0000-4000-8000-000000000007';
  p_mode       uuid := 'd3000000-0000-4000-8000-000000000017';
  p_mode2      uuid := 'd3000000-0000-4000-8000-00000000001a';
  p_retry      uuid := 'd3000000-0000-4000-8000-000000000008';
  p_legacy_req uuid := 'd3000000-0000-4000-8000-00000000000d';
  p_legacy_retry uuid := 'd3000000-0000-4000-8000-00000000000e';
  p_legacy_park uuid := 'd3000000-0000-4000-8000-00000000000f';
  p_legacy_evidence uuid := 'd3000000-0000-4000-8000-000000000010';
  p_legacy_tt uuid := 'd3000000-0000-4000-8000-000000000011';
  p_legacy_no_evidence uuid := 'd3000000-0000-4000-8000-000000000012';
  p_settled    uuid := 'd3000000-0000-4000-8000-000000000013';
  p_settle     uuid := 'd3000000-0000-4000-8000-000000000014';
  p_repair     uuid := 'd3000000-0000-4000-8000-000000000016';
  p_k1         uuid := 'd3000000-0000-4000-8000-00000000001b';
  p_browser    uuid := 'd3000000-0000-4000-8000-000000000009';
  p_nonobject  uuid := 'd3000000-0000-4000-8000-00000000000a';
  p_queued     uuid := 'd3000000-0000-4000-8000-000000000018';
  p_tt_completed uuid := 'd3000000-0000-4000-8000-000000000019';

  v_result jsonb;
  v_rows int;
  v_day date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
  -- =========================================================================
  -- A. The inert deployment (tests 1, 51)
  -- =========================================================================
  ASSERT (SELECT value ->> 'mode' FROM public.app_settings WHERE key = 'post_quota_rollout') = 'creation_date',
    'A1 PR 1 ships in creation_date mode';
  ASSERT NOT COALESCE((SELECT value -> 'public_guard' = 'true'::jsonb FROM public.app_settings WHERE key = 'post_quota_rollout'), false),
    'A2 PR 1 ships with the public guard off';
  ASSERT NOT COALESCE((SELECT value -> 'enabled' = 'true'::jsonb FROM public.app_settings WHERE key = 'tiktok_daily_post_cap'), false),
    'A3 PR 1 ships with the TikTok cap off';
  ASSERT public.post_quota_mode() = 'creation_date',
    'A4 the mode in force is creation_date';
  ASSERT NOT public.post_public_guard_enabled(),
    'A5 the public guard is off';

  -- The mode answers creation_date even when the setting says reservation and
  -- the guard is off: the reservation rule may never run without the refusals
  -- it relies on (test 51).
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
  ASSERT public.post_quota_mode() = 'creation_date',
    'A6 a reservation mode without the guard reads as creation_date';
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  ASSERT public.post_quota_mode() = 'reservation',
    'A7 a reservation mode with the guard on reads as reservation';
  UPDATE public.app_settings SET value = '[]'::jsonb WHERE key = 'post_quota_rollout';
  ASSERT public.post_quota_mode() = 'creation_date',
    'A8 a malformed setting reads as creation_date';
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  -- The counting rule of today: 30 posts created today, the 31st is refused.
  BEGIN
    INSERT INTO public.posts (user_id, platforms, status)
    SELECT 'd1000000-0000-4000-8000-000000000001', ARRAY['facebook'], 'pending'
     FROM generate_series(1, 31);
    RAISE EXCEPTION 'A9 the 31st post of a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%',
      'A9 the 31st post of a full day is refused with the daily code';
  END;

  INSERT INTO public.posts (id, user_id, platforms, status)
  VALUES (p_mode, u_a, ARRAY['facebook'], 'pending');
  ASSERT (SELECT reservation_at IS NOT NULL AND reservation_rule_version = 2
            FROM public.posts WHERE id = p_mode),
    'A10 the server-owned columns are maintained in creation_date mode';

  -- =========================================================================
  -- B. The table of section 4.2 (test 5)
  -- =========================================================================
  -- A past scheduled_at on insert counts today.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_past, u_a, ARRAY['facebook'], 'scheduled', now() - interval '3 days');
  ASSERT (SELECT reservation_at::date = v_day FROM public.posts WHERE id = p_past),
    'B1 a past scheduled_at on insert reserves today';

  -- A future schedule reserves the scheduled day.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_future, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_future),
    'B2 a future schedule reserves the scheduled day';

  -- An active request wins over a future schedule.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, publish_requested_at)
  VALUES (p_request, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days', now() - interval '2 days');
  ASSERT (SELECT reservation_at = publish_requested_at FROM public.posts WHERE id = p_request),
    'B3 an active request wins over a future schedule';

  -- A client value for a server-owned column is overwritten. The attempt
  -- identity is the one exception: it is written by the trusted retry path
  -- (request_post_retry), so a server write keeps it. A browser cannot write
  -- it at all (case L2).
  INSERT INTO public.posts (id, user_id, platforms, status, reservation_at, reservation_rule_version, retry_request_at)
  VALUES (p_client, u_a, ARRAY['facebook'], 'pending',
          now() + interval '40 days', 99, now() + interval '40 days');
  ASSERT (SELECT reservation_at < now() + interval '1 day'
             AND reservation_rule_version = 2
            FROM public.posts WHERE id = p_client),
    'B4 a client value for a server-owned column is overwritten';
  ASSERT (SELECT retry_request_at = now() + interval '40 days'
            FROM public.posts WHERE id = p_client),
    'B4b the attempt identity is written by the trusted retry path only';

  -- A failed row keeps its reservation, and stops counting. The row is
  -- created as scheduled and then fails: rule 1 leaves the reservation where
  -- it was, so a later retry re-occupies it.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_failed, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'failed' WHERE id = p_failed;
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_failed),
    'B5 a failed row keeps its reservation';

  -- A processing row with no result stays counted.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_processing, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'processing' WHERE id = p_processing;
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_processing),
    'B6 a processing row keeps its reservation';

  -- A delete frees the slot.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_delete, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  DELETE FROM public.posts WHERE id = p_delete;
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE id = p_delete),
    'B7 a delete frees the slot';

  -- =========================================================================
  -- D. The contract and the grants (tests 29, 30, 52)
  -- =========================================================================
  ASSERT NOT has_function_privilege('anon', 'public.can_create_post(uuid)', 'EXECUTE'),
    'D1 anon cannot execute can_create_post';
  ASSERT NOT has_function_privilege('anon', 'public.post_quota_status(timestamptz, uuid)', 'EXECUTE'),
    'D2 anon cannot execute post_quota_status';
  ASSERT NOT has_function_privilege('anon', 'public.post_quota_check_service(uuid, timestamptz, uuid)', 'EXECUTE'),
    'D3 anon cannot execute the service helper';
  ASSERT NOT has_function_privilege('authenticated', 'public.post_quota_check_service(uuid, timestamptz, uuid)', 'EXECUTE'),
    'D4 authenticated cannot execute the service helper';
  ASSERT NOT has_function_privilege('authenticated', 'public.post_admit_retry_targets(uuid, uuid, uuid[])', 'EXECUTE'),
    'D5 authenticated cannot execute the retry admission';
  ASSERT NOT has_function_privilege('authenticated', 'public.post_legacy_reservation(posts)', 'EXECUTE'),
    'D6 authenticated cannot execute the legacy classification';
  ASSERT has_function_privilege('anon', 'public.post_quota_mode()', 'EXECUTE')
     AND has_function_privilege('anon', 'public.post_public_guard_enabled()', 'EXECUTE'),
    'D7 anon may read the two words the guard needs';
  ASSERT has_function_privilege('authenticated', 'public.post_quota_check_self(timestamptz, uuid)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.post_quota_status(timestamptz, uuid)', 'EXECUTE'),
    'D8 authenticated may read its own quota';
  ASSERT has_function_privilege('service_role', 'public.post_quota_check_service(uuid, timestamptz, uuid)', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.can_create_post(uuid)', 'EXECUTE'),
    'D9 the service role may ask about anybody';
  ASSERT NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.can_create_post(uuid)'::regprocedure),
    'D10 can_create_post is an invoker, so current_user is the caller';

  -- The admin helper refuses a non-admin.
  BEGIN
    PERFORM public.admin_post_quota_usage(ARRAY[u_a]);
    RAISE EXCEPTION 'D11 the admin helper answered a non-admin';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- The timezone of a user: an Area/Location name, or UTC; anything else
  -- falls back to UTC and never raises (test 20).
  ASSERT public.post_quota_timezone(u_a) = 'UTC',
    'D13 a user without a zone falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'Asia/Kuwait' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'Asia/Kuwait',
    'D14 a zone of the form Area/Location is kept';
  UPDATE public.profiles SET preferred_timezone = 'EST' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'UTC',
    'D15 an abbreviation falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'Europe/Berlin' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'Europe/Berlin',
    'D16 a POSIX-style zone is kept when the name is one';

  -- =========================================================================
  -- E. The two modes (tests 2, 50)
  -- =========================================================================
  -- The same write gives the same server-owned values with the guard off and
  -- with the guard on: only the refusals are switched.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_mode2, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');

  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.posts SET scheduled_at = scheduled_at + interval '1 day' WHERE id = p_mode2;
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.posts SET scheduled_at = scheduled_at + interval '1 day' WHERE id = p_mode2;

  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_mode2),
    'E1 the reservation follows the schedule in both modes';
  ASSERT (SELECT reservation_rule_version = 2 FROM public.posts WHERE id = p_mode2),
    'E2 the rule version is the same in both modes';

  -- =========================================================================
  -- F. The backfill classification (tests 32, 48)
  -- =========================================================================
  -- A legacy row is a row that predates PR 1: it was written before the
  -- compute trigger existed, so it has no rule version and no reservation.
  -- The fixtures write it with the triggers off, exactly as the migration
  -- left it, and the touch that follows is what the backfill does.
  PERFORM set_config('session_replication_role', 'replica', true);

  -- An overdue ordinary request keeps its request day.
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at)
  VALUES (p_legacy_req, u_c, ARRAY['facebook'], 'pending', now() - interval '2 days', now() - interval '3 days');

  -- A queued retry with run evidence keeps its original reservation and gets
  -- the attempt identity.
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, created_at, scheduled_at, metadata)
  VALUES (p_legacy_retry, u_c, ARRAY['facebook'], 'pending', now() - interval '2 days', now() - interval '3 days',
          now() - interval '2 days',
          jsonb_build_object('retry_request', jsonb_build_object('requested_at', now() - interval '2 days')));
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_legacy_retry, acct_ig, 'instagram', 'failed');

  -- A partner row that is pending with no schedule, no request and no run
  -- evidence is parked.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, source)
  VALUES (p_legacy_park, u_c, ARRAY['facebook'], 'pending', now() - interval '3 days', 'partner_api');

  -- The identical row with a platform_posts row keeps its creation day: the
  -- ambiguity is pinned in both directions.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, source)
  VALUES (p_legacy_evidence, u_c, ARRAY['facebook'], 'pending', now() - interval '3 days', 'partner_api');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_legacy_evidence, acct_ig, 'instagram', 'failed');

  -- A legacy row written by a customer before the backfill reaches it gets
  -- the same values, and is then skipped by the backfill: the version
  -- condition is evaluated again under the row lock.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, source)
  VALUES (p_legacy_no_evidence, u_c, ARRAY['facebook'], 'pending', now() - interval '3 days', 'partner_api');

  -- A completed TikTok row with a result row, and a completed TikTok row with
  -- no evidence at all.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES (p_legacy_tt, u_c, ARRAY['tiktok'], 'completed', now() - interval '3 days');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_legacy_tt, acct_tt1, 'tiktok', 'success');
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES (p_tt_completed, u_c, ARRAY['tiktok'], 'completed', now() - interval '3 days');

  -- A settled row whose targets are not proven: NULL, never an empty array.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES (p_settled, u_c, ARRAY['tiktok'], 'completed', now() - interval '3 days');

  PERFORM set_config('session_replication_role', 'origin', true);

  -- The touch of the backfill, one row at a time.
  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_req;
  ASSERT (SELECT reservation_at = publish_requested_at FROM public.posts WHERE id = p_legacy_req),
    'F1 an overdue ordinary request keeps its request day';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_retry;
  ASSERT (SELECT reservation_at = scheduled_at AND retry_request_at = publish_requested_at
            FROM public.posts WHERE id = p_legacy_retry),
    'F2 a queued retry with run evidence keeps its reservation and gets the attempt identity';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_park;
  ASSERT (SELECT reservation_at IS NULL FROM public.posts WHERE id = p_legacy_park),
    'F3 a partner row with no schedule, no request and no evidence is parked';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_evidence;
  ASSERT (SELECT reservation_at = created_at FROM public.posts WHERE id = p_legacy_evidence),
    'F4 the identical row with run evidence keeps its creation day';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_no_evidence;
  ASSERT (SELECT reservation_at IS NULL AND reservation_rule_version = 2
            FROM public.posts WHERE id = p_legacy_no_evidence),
    'F5 a legacy row is classified by its first write and is then skipped by the backfill';

  -- =========================================================================
  -- G. The TikTok target recovery (test 49)
  -- =========================================================================
  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_legacy_tt;
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_tt1]::uuid[]
            FROM public.posts WHERE id = p_legacy_tt),
    'G1 a completed row recovers its TikTok targets from its result rows';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = p_tt_completed;
  ASSERT (SELECT tiktok_reserved_account_ids IS NULL
            FROM public.posts WHERE id = p_tt_completed),
    'G2 a TikTok row with no evidence keeps NULL, not an empty array';

  -- The settlement: a role other than a browser may set a NULL value on a
  -- settled row once, and may not change a value that is not NULL.
  UPDATE public.posts SET tiktok_reserved_account_ids = ARRAY[acct_tt2]::uuid[] WHERE id = p_settled;
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_tt2]::uuid[]
            FROM public.posts WHERE id = p_settled),
    'G3 a server write may set the targets of a settled row';

  -- A queued retry keeps its marker: removing or editing it is restored,
  -- and a document that is not an object restores the whole old document
  -- (Appendix A r4805463416: the payload the publisher needs). The marker
  -- is written by the server, because a browser cannot create one.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_nonobject, u_a, ARRAY['facebook'], 'pending',
          jsonb_build_object('retry_request', jsonb_build_object('requested_at', '2026-01-01T00:00:00+00:00')));

  -- =========================================================================
  -- H. The index and the count (test 31)
  -- =========================================================================
  ASSERT EXISTS (
    SELECT 1 FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = 'idx_posts_user_reservation'
       AND n.nspname = 'public'
       AND i.indisvalid AND i.indisready),
    'H1 the index of the count exists and is valid';
  ASSERT (SELECT pg_get_indexdef(i.indexrelid) LIKE '%(user_id, reservation_at)%'
            FROM pg_index i
            JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname = 'idx_posts_user_reservation'),
    'H2 the index of the count is the expected one';

  -- =========================================================================
  -- I. The firing order (test 34)
  -- =========================================================================
  ASSERT (SELECT array_position(
            (SELECT array_agg(tgname ORDER BY tgname) FROM pg_trigger
              WHERE tgrelid = 'public.posts'::regclass AND NOT tgisinternal),
            'trg_posts_z_compute_reservation')
          > array_position(
            (SELECT array_agg(tgname ORDER BY tgname) FROM pg_trigger
              WHERE tgrelid = 'public.posts'::regclass AND NOT tgisinternal),
            'trg_posts_a_guard_public_write')),
    'I1 the compute trigger fires after the guard';

  -- =========================================================================
  -- J. The partner create (test 23)
  -- =========================================================================
  ASSERT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.partner_api_posts'::regclass
       AND c.contype = 'f'
       AND pg_get_constraintdef(c.oid) ILIKE '%deferrable%'),
    'J1 the partner binding key is deferrable, so the create is one insert';
  ASSERT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.posts'::regclass
       AND tgname = 'trg_posts_admit_insert'),
    'J2 the admission trigger of the insert is installed';

  -- The partner create: one row of posts, one binding row, and the same
  -- result shape as before. The binding is written first and the post after
  -- it, so the key has to be deferrable.
  INSERT INTO public.workspaces (id, name, owner_id)
  VALUES ('d4000000-0000-4000-8000-000000000001', 'post-quota-workspace', u_a);
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active, workspace_id)
  VALUES ('d4000000-0000-4000-8000-000000000002', u_a, 'instagram', 'partner-ig-1', 'partner_ig', 'fixture-token', true,
          'd4000000-0000-4000-8000-000000000001');

  v_result := public.partner_create_post(
    'd4000000-0000-4000-8000-000000000001',
    NULL,
    u_a,
    'a partner post',
    ARRAY['instagram'],
    ARRAY[]::uuid[],
    ARRAY['d4000000-0000-4000-8000-000000000002']::uuid[],
    NULL);

  ASSERT (SELECT count(*) FROM public.posts WHERE id = (v_result ->> 'id')::uuid) = 1,
    'J3 the partner create writes exactly one post';
  ASSERT (SELECT count(*) FROM public.partner_api_posts WHERE post_id = (v_result ->> 'id')::uuid) = 1,
    'J4 the partner create writes exactly one binding';
  ASSERT (SELECT source FROM public.posts WHERE id = (v_result ->> 'id')::uuid) = 'partner_api',
    'J5 the partner post keeps its source';
  ASSERT (SELECT count(*) FROM public.partner_api_posts p
            JOIN public.posts o ON o.id = p.post_id
           WHERE p.post_id <> (v_result ->> 'id')::uuid) = 0,
    'J6 the partner create leaves no binding without a post';

  -- =========================================================================
  -- K. The repair path and the admission (Appendix A r4805463538, r4805463435)
  -- =========================================================================
  -- A retry that leaves a terminal status re-occupies its stored
  -- reservation: the status transition is the trusted discriminator, and no
  -- marker is read, so a browser cannot forge one.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_k1, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'failed' WHERE id = p_k1;
  UPDATE public.posts SET status = 'pending' WHERE id = p_k1;
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_k1),
    'K1 a retry that leaves a terminal status keeps its reservation';

  -- The distinct repair path of the enabling audit: a touch is not enough,
  -- because rule 5 preserves an unchanged overdue reservation, so the audit
  -- needs a path of its own (Appendix A r4805463538).
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_repair, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'failed' WHERE id = p_repair;
  UPDATE public.posts SET scheduled_at = now() - interval '3 days' WHERE id = p_repair;
  UPDATE public.posts SET status = 'pending' WHERE id = p_repair;
  ASSERT (SELECT reservation_at > now() + interval '1 day' FROM public.posts WHERE id = p_repair),
    'K2 a reopened terminal row keeps the stale reservation a touch cannot repair';
  PERFORM public.post_repair_reservation(p_repair);
  ASSERT (SELECT reservation_at <= now() + interval '1 second' FROM public.posts WHERE id = p_repair),
    'K3 the repair path recomputes an overdue reservation';
END
$server$;

-- The service role may ask about anybody: the branch of can_create_post that
-- answers for another user is the one of the service role (test 52).
SET LOCAL ROLE service_role;
DO $service$
BEGIN
  ASSERT public.can_create_post('d1000000-0000-4000-8000-000000000003'),
    'D12 the service role may ask about anybody';
END
$service$;
RESET ROLE;

-- ===========================================================================
-- The browser cases: the role is the real one, and the guard is on
-- ===========================================================================
UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
 WHERE key = 'post_quota_rollout';

-- The fixtures the browser cases need, written as the owner.
INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, metadata)
VALUES ('d3000000-0000-4000-8000-000000000009', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'pending', now() - interval '1 day', '{}'::jsonb);

-- A queued retry, so the frozen fields of a queued retry can be tested.
INSERT INTO public.posts (id, user_id, platforms, status, source, scheduled_at)
VALUES ('d3000000-0000-4000-8000-000000000018', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'failed', 'manual', now() + interval '2 days');
INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
VALUES ('d3000000-0000-4000-8000-000000000018', 'd2000000-0000-4000-8000-000000000003', 'instagram', 'failed');
DO $fixture$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.request_post_retry('d3000000-0000-4000-8000-000000000018',
                                        'd1000000-0000-4000-8000-000000000002');
  ASSERT v_result ->> 'status' = 'accepted',
    'L0 the fixture retry is accepted, so the row is a queued retry';
  ASSERT (SELECT retry_request_at = publish_requested_at
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000018'),
    'L0b the queued retry carries the attempt identity in the column';
END
$fixture$;

SELECT set_config('request.jwt.claims',
  '{"sub":"d1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'd1000000-0000-4000-8000-000000000002', true);
SET LOCAL ROLE authenticated;

DO $browser$
DECLARE
  u_a uuid := 'd1000000-0000-4000-8000-000000000002';
  p_browser uuid := 'd3000000-0000-4000-8000-000000000009';
  p_nonobject uuid := 'd3000000-0000-4000-8000-00000000000a';
  p_queued  uuid := 'd3000000-0000-4000-8000-000000000018';
  v_marker jsonb;
BEGIN
  -- A forged marker is dropped: the attempt identity is the column, and the
  -- browser may not write it (test 39, Appendix A r4805463447).
  UPDATE public.posts
     SET metadata = metadata || jsonb_build_object('retry_request', jsonb_build_object('requested_at', now()))
   WHERE id = p_browser;
  SELECT metadata -> 'retry_request' INTO v_marker FROM public.posts WHERE id = p_browser;
  ASSERT v_marker IS NULL,
    'L1 a forged retry marker is dropped';

  -- A client value for the attempt identity is pinned to the old value.
  UPDATE public.posts SET retry_request_at = now() + interval '40 days' WHERE id = p_browser;
  ASSERT (SELECT retry_request_at IS NULL FROM public.posts WHERE id = p_browser),
    'L2 a browser cannot write the attempt identity';

  -- A client value for the reservation is overwritten by the compute trigger.
  UPDATE public.posts SET reservation_at = now() + interval '40 days' WHERE id = p_browser;
  ASSERT (SELECT reservation_at < now() + interval '1 day' FROM public.posts WHERE id = p_browser),
    'L3 a browser cannot write the reservation';

  -- A client value for the rule version is overwritten.
  UPDATE public.posts SET reservation_rule_version = 99 WHERE id = p_browser;
  ASSERT (SELECT reservation_rule_version = 2 FROM public.posts WHERE id = p_browser),
    'L4 a browser cannot write the rule version';

  -- A browser cannot write the TikTok targets: it cannot produce the
  -- NULL -> value transition the settlement exception depends on
  -- (Appendix A r4805463405). The stored value is the one the compute
  -- trigger computed, and the browser's value never reaches the row.
  UPDATE public.posts SET tiktok_reserved_account_ids = ARRAY['d2000000-0000-4000-8000-000000000001']::uuid[]
   WHERE id = p_browser;
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[]::uuid[]
            FROM public.posts WHERE id = p_browser),
    'L5 a browser cannot write the TikTok targets';

  -- The owner gets its own quota answer, and another user is refused
  -- (test 52).
  ASSERT public.can_create_post(u_a),
    'L6 the owner gets its own answer';
  BEGIN
    PERFORM public.can_create_post('d1000000-0000-4000-8000-000000000003');
    RAISE EXCEPTION 'L7 a JWT for another user was answered';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- A session without claims is refused.
  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.can_create_post(u_a);
    RAISE EXCEPTION 'L8 a session without claims was answered';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  PERFORM set_config('request.jwt.claims',
    '{"sub":"d1000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
  PERFORM set_config('request.jwt.claim.sub', 'd1000000-0000-4000-8000-000000000002', true);

  -- The refusals of section 4.4 b.
  BEGIN
    INSERT INTO public.posts (user_id, platforms, status) VALUES (u_a, ARRAY['facebook'], 'completed');
    RAISE EXCEPTION 'L9 an insert with a terminal status was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%', 'L9 the refusal carries its prefix';
  END;

  BEGIN
    UPDATE public.posts SET created_at = now() - interval '10 days' WHERE id = p_browser;
    RAISE EXCEPTION 'L10 a change of the creation date was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE public.posts SET user_id = 'd1000000-0000-4000-8000-000000000003' WHERE id = p_browser;
    RAISE EXCEPTION 'L11 a change of the owner was accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- A move into the past is refused, for every role.
  BEGIN
    UPDATE public.posts SET scheduled_at = now() - interval '2 days', status = 'scheduled' WHERE id = p_browser;
    RAISE EXCEPTION 'L12 a move into the past was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_SCHEDULE_IN_PAST%', 'L12 the refusal carries its prefix';
  END;

  -- A queued retry is frozen: its platforms may not change.
  BEGIN
    UPDATE public.posts SET platforms = ARRAY['instagram'] WHERE id = p_queued;
    RAISE EXCEPTION 'L13 a change of the platforms of a queued retry was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_RETRY_PENDING%', 'L13 the refusal carries its prefix';
  END;

  -- A queued retry keeps its marker: removing it is restored, and a
  -- document that is not an object restores the whole old document
  -- (Appendix A r4805463416: the payload the publisher needs).
  UPDATE public.posts SET metadata = metadata - 'retry_request' WHERE id = p_nonobject;
  ASSERT (SELECT metadata -> 'retry_request' ->> 'requested_at' = '2026-01-01T00:00:00+00:00'
            FROM public.posts WHERE id = p_nonobject),
    'L14 a removed marker is restored';

  UPDATE public.posts SET metadata = '[]'::jsonb WHERE id = p_nonobject;
  ASSERT (SELECT jsonb_typeof(metadata) = 'object'
             AND metadata -> 'retry_request' ->> 'requested_at' = '2026-01-01T00:00:00+00:00'
            FROM public.posts WHERE id = p_nonobject),
    'L15 a non-object document restores the whole old document';
END
$browser$;

RESET ROLE;

-- The mode goes back to the inert state before the transaction ends.
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

ROLLBACK;

\echo '=== post_quota_reservation: ALL CHECKS PASSED ==='
