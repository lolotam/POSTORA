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
  ('d2000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-000000000002', 'instagram', 'ig-1', 'ig_one', 'fixture-token', true),
  -- The account of the legacy user: a result row of another user may never
  -- become a target of this one (Appendix A r4805463501).
  ('d2000000-0000-4000-8000-000000000007', 'd1000000-0000-4000-8000-000000000004', 'tiktok', 'tt-7', 'legacy_one', 'fixture-token', true);

-- The fixtures of the finite cases (Plan section 5): a user with two posts a
-- day and four a month, a user whose monthly limit is unlimited, a user whose
-- daily limit is unlimited, a user of the TikTok cap, an admin, and a user
-- with no override at all.
INSERT INTO auth.users (id, email) VALUES
  ('d1000000-0000-4000-8000-000000000005', 'post-quota-e@example.invalid'),
  ('d1000000-0000-4000-8000-000000000006', 'post-quota-f@example.invalid'),
  ('d1000000-0000-4000-8000-000000000007', 'post-quota-g@example.invalid'),
  ('d1000000-0000-4000-8000-000000000008', 'post-quota-h@example.invalid'),
  ('d1000000-0000-4000-8000-000000000009', 'post-quota-i@example.invalid'),
  ('d1000000-0000-4000-8000-00000000000a', 'post-quota-j@example.invalid');

INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES
  ('d1000000-0000-4000-8000-000000000005', 2, 4, -1),
  ('d1000000-0000-4000-8000-000000000006', 30, -1, -1),
  ('d1000000-0000-4000-8000-000000000007', -1, 3, -1),
  ('d1000000-0000-4000-8000-000000000008', 2, 4, -1),
  ('d1000000-0000-4000-8000-00000000000a', 30, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

-- The fallback user has no override: the arbiter falls back to the free
-- literals of the plan.
UPDATE public.user_quotas
   SET max_posts_per_day = NULL, max_posts_per_month = NULL
 WHERE user_id = 'd1000000-0000-4000-8000-000000000009';

INSERT INTO public.user_roles (user_id, role)
VALUES ('d1000000-0000-4000-8000-000000000008', 'admin')
ON CONFLICT DO NOTHING;

UPDATE public.profiles SET preferred_timezone = 'Asia/Kuwait'
 WHERE id = 'd1000000-0000-4000-8000-000000000005';

INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('d2000000-0000-4000-8000-000000000004', 'd1000000-0000-4000-8000-000000000005', 'tiktok', 'tt-4', 'kuwait_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000005', 'd1000000-0000-4000-8000-000000000005', 'tiktok', 'tt-5', 'kuwait_two', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000006', 'd1000000-0000-4000-8000-000000000008', 'tiktok', 'tt-6', 'admin_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000008', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-8', 'cap_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000009', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-9', 'cap_two', 'fixture-token', true);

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
  UPDATE public.profiles SET preferred_timezone = 'America/Argentina/Buenos_Aires' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'America/Argentina/Buenos_Aires',
    'D16 a zone of three segments is kept';
  UPDATE public.profiles SET preferred_timezone = 'EST5EDT,M3.2.0,M11.1.0' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'UTC',
    'D16b a POSIX rule is not an IANA name and falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'posix/UTC' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'UTC',
    'D16c the posix/ prefix falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'right/UTC' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'UTC',
    'D16d the right/ prefix falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'SystemV/EST5' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'UTC',
    'D16e the SystemV/ prefix falls back to UTC';
  UPDATE public.profiles SET preferred_timezone = 'Europe/Berlin' WHERE id = u_b;
  ASSERT public.post_quota_timezone(u_b) = 'Europe/Berlin',
    'D16f a zone of the form Area/Location is kept';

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
  VALUES (p_legacy_tt, 'd2000000-0000-4000-8000-000000000007', 'tiktok', 'success');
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
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY['d2000000-0000-4000-8000-000000000007']::uuid[]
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
            'trg_zzz_posts_compute_reservation')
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

-- ===========================================================================
-- M. The finite limits (Plan section 5)
-- ===========================================================================
-- The admission is checked against the bucket the statement touched, not
-- against today: a bulk reschedule onto a future day is checked against that
-- day, and a move that leaves a full bucket is refused as a whole.
DO $limits$
DECLARE
  u_lim   uuid := 'd1000000-0000-4000-8000-000000000005';
  u_30x   uuid := 'd1000000-0000-4000-8000-000000000006';
  u_x3    uuid := 'd1000000-0000-4000-8000-000000000007';
  u_admin uuid := 'd1000000-0000-4000-8000-000000000008';
  u_free  uuid := 'd1000000-0000-4000-8000-000000000009';

  v_detail jsonb;
  v_message text;
  v_today date;
  v_utc_today date;
  v_tomorrow date;
  v_i integer;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  v_today := (now() AT TIME ZONE 'Asia/Kuwait')::date;
  v_utc_today := (now() AT TIME ZONE 'UTC')::date;
  v_tomorrow := v_today + 1;

  -- -----------------------------------------------------------------------
  -- The daily limit: two posts a day, the third is refused
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_lim, ARRAY['facebook'], 'pending');
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_lim, ARRAY['facebook'], 'pending');

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_lim, ARRAY['facebook'], 'pending');
    RAISE EXCEPTION 'M1 the third post of a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%', 'M1 the third post of a full day is refused';
    ASSERT v_detail ->> 'scope' = 'daily', 'M2 the refusal names the daily scope';
    ASSERT v_detail ->> 'mode' = 'reservation', 'M3 the refusal names the mode';
    ASSERT v_detail -> 'allowed' = 'false'::jsonb, 'M4 the refusal is not allowed';
    ASSERT v_detail ->> 'unlimited' = 'false', 'M5 the refusal is not unlimited';
    ASSERT v_detail ->> 'limit_source' = 'override', 'M6 the limit comes from the override';
    ASSERT v_detail ->> 'timezone' = 'Asia/Kuwait', 'M7 the refusal names the zone of the profile';
    ASSERT v_detail ->> 'timezone_source' = 'profile', 'M8 the zone comes from the profile';
    ASSERT v_detail ->> 'requested' = '1', 'M9 the refusal names the number of posts asked for';
    ASSERT v_detail -> 'daily' ->> 'limit' = '2', 'M10 the refusal names the daily limit';
    ASSERT v_detail -> 'daily' ->> 'used' = '2', 'M11 the refusal names the posts already reserved';
    ASSERT v_detail -> 'daily' ->> 'day' = v_today::text, 'M12 the refusal names the day';
    ASSERT (v_detail -> 'daily' ->> 'resets_at')::timestamptz
             = public.post_quota_next_local_midnight('Asia/Kuwait', v_today),
      'M13 the refusal names the reset of the day';
    ASSERT v_detail -> 'monthly' ->> 'limit' = '4', 'M14 the refusal names the monthly limit';
    ASSERT v_detail -> 'monthly' ->> 'month' = to_char(v_today, 'YYYY-MM'),
      'M15 the refusal names the month';
    ASSERT v_detail -> 'tiktok' = '[]'::jsonb, 'M16 the refusal carries no TikTok account';
    ASSERT v_message LIKE '%your account allows 2 posts per day%',
      'M17 an override is worded as the account';
    ASSERT v_message NOT LIKE '%plan allows%',
      'M18 an override never names a plan';
  END;

  -- -----------------------------------------------------------------------
  -- The monthly limit of a user whose daily limit is unlimited
  -- -----------------------------------------------------------------------
  FOR v_i IN 1..3 LOOP
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_x3, ARRAY['facebook'], 'pending');
  END LOOP;

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_x3, ARRAY['facebook'], 'pending');
    RAISE EXCEPTION 'M19 a fourth post of the month was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
    ASSERT SQLERRM LIKE 'POST_QUOTA_MONTHLY_EXCEEDED%', 'M19 the fourth post of the month is refused';
    ASSERT v_detail ->> 'scope' = 'monthly', 'M20 the refusal names the monthly scope';
    ASSERT v_detail -> 'monthly' ->> 'limit' = '3', 'M21 the refusal names the monthly limit';
    ASSERT v_detail -> 'monthly' ->> 'used' = '3', 'M22 the refusal names the posts already reserved';
    ASSERT v_detail -> 'monthly' ->> 'month' = to_char(v_utc_today, 'YYYY-MM'),
      'M23 the refusal names the month';
    ASSERT (v_detail -> 'monthly' ->> 'resets_at')::timestamptz
             = public.post_quota_next_local_midnight(
                 'UTC',
                 (date_trunc('month', v_utc_today)::date + interval '1 month' - interval '1 day')::date),
      'M24 the refusal names the reset of the month';
    ASSERT v_message LIKE '%your account allows 3 posts per month%',
      'M25 the monthly refusal is worded as the account';
  END;

  -- The daily scope of that user is unlimited: four posts on ONE day were
  -- accepted, so the daily scope never refused them.
  ASSERT (SELECT public.post_quota_usage(u_x3, v_utc_today, 'daily')) = 3,
    'M26 an unlimited daily scope never refuses a post of the same day';

  -- -----------------------------------------------------------------------
  -- A user whose monthly limit is unlimited
  -- -----------------------------------------------------------------------
  FOR v_i IN 1..30 LOOP
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_30x, ARRAY['facebook'], 'pending');
  END LOOP;

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_30x, ARRAY['facebook'], 'pending');
    RAISE EXCEPTION 'M27 the thirty-first post of a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%', 'M27 the thirty-first post of a full day is refused';
  END;

  -- The month now holds thirty posts and the monthly limit is unlimited: the
  -- post of tomorrow is accepted, so the monthly scope was skipped.
  INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
  VALUES (u_30x, ARRAY['facebook'], 'scheduled',
          (v_tomorrow::text || ' 12:00:00+03')::timestamptz);
  ASSERT (SELECT public.post_quota_usage(u_30x, v_utc_today, 'monthly')) = 31,
    'M28 an unlimited monthly scope never refuses a post of the same month';

  -- -----------------------------------------------------------------------
  -- The fallback of the arbiter: a user with no override at all
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_free, ARRAY['facebook'], 'pending');
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_free, ARRAY['facebook'], 'pending');

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_free, ARRAY['facebook'], 'pending');
    RAISE EXCEPTION 'M29 the third post of a user with no override was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
    ASSERT v_detail ->> 'limit_source' = 'fallback', 'M29 the limit of a user with no override is the fallback';
    ASSERT v_detail -> 'daily' ->> 'limit' = '2', 'M30 the fallback daily limit is the free literal';
    ASSERT v_message LIKE '%allows 2 posts per day%',
      'M31 the fallback refusal names the limit it applied';
  END;

  -- -----------------------------------------------------------------------
  -- The admin skips the plan scopes
  -- -----------------------------------------------------------------------
  FOR v_i IN 1..6 LOOP
    INSERT INTO public.posts (user_id, platforms, status)
    VALUES (u_admin, ARRAY['facebook'], 'pending');
  END LOOP;
  ASSERT (SELECT public.post_quota_usage(u_admin, v_utc_today, 'daily')) = 6,
    'M32 an admin is not limited by the plan scopes';

  -- -----------------------------------------------------------------------
  -- The bucket of the statement, not the bucket of today
  -- -----------------------------------------------------------------------
  -- One post of tomorrow, and one move of a post of today onto tomorrow: the
  -- day of tomorrow is checked, and it has room.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES ('d3000000-0000-4000-8000-000000000030', u_lim, ARRAY['facebook'], 'scheduled',
          (v_tomorrow::text || ' 12:00:00+03')::timestamptz);
  UPDATE public.posts
     SET scheduled_at = (v_tomorrow::text || ' 13:00:00+03')::timestamptz
   WHERE id = 'd3000000-0000-4000-8000-000000000030';
  ASSERT (SELECT public.post_quota_usage(u_lim, v_tomorrow, 'daily')) = 1,
    'M33 a move is counted on the day it moves to';

  -- The second post of tomorrow fills the day. A third one is refused, and
  -- the refusal names the day of tomorrow and not the day of today.
  INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
  VALUES (u_lim, ARRAY['facebook'], 'scheduled', (v_tomorrow::text || ' 14:00:00+03')::timestamptz);

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
    VALUES (u_lim, ARRAY['facebook'], 'scheduled', (v_tomorrow::text || ' 15:00:00+03')::timestamptz);
    RAISE EXCEPTION 'M34 a third post of tomorrow was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    ASSERT v_detail -> 'daily' ->> 'day' = v_tomorrow::text,
      'M34 the refusal names the day of the statement';
    ASSERT v_detail -> 'daily' ->> 'used' = '2',
      'M35 the refusal counts the posts of that day';
  END;

  -- -----------------------------------------------------------------------
  -- A bulk reschedule is refused as a whole
  -- -----------------------------------------------------------------------
  -- Two posts of today are moved onto tomorrow, which has one free slot: the
  -- whole statement is refused and neither post moves.
  BEGIN
    UPDATE public.posts
       SET scheduled_at = (v_tomorrow::text || ' 16:00:00+03')::timestamptz
     WHERE user_id = u_lim
       AND status = 'pending'
       AND scheduled_at IS NULL;
    RAISE EXCEPTION 'M36 a bulk reschedule onto a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%', 'M36 a bulk reschedule onto a full day is refused';
  END;

  ASSERT (SELECT public.post_quota_usage(u_lim, v_today, 'daily')) = 2,
    'M37 a refused bulk reschedule leaves every post where it was';
  ASSERT (SELECT public.post_quota_usage(u_lim, v_tomorrow, 'daily')) = 2,
    'M38 a refused bulk reschedule leaves the target day as it was';

  -- -----------------------------------------------------------------------
  -- The exclusion of a post from the count
  -- -----------------------------------------------------------------------
  ASSERT (SELECT (public.post_quota_check_service(u_lim, now(), NULL) ->> 'allowed') = 'false'),
    'M39 the service helper refuses a full day';
  ASSERT (SELECT (public.post_quota_check_service(
                    u_lim, now(),
                    (SELECT id FROM public.posts
                      WHERE user_id = u_lim AND reservation_at IS NOT NULL
                        AND (reservation_at AT TIME ZONE 'Asia/Kuwait')::date = v_today
                      ORDER BY id LIMIT 1)) ->> 'allowed') = 'true'),
    'M40 the excluded post is not counted';

  -- -----------------------------------------------------------------------
  -- The zone of the profile decides the day
  -- -----------------------------------------------------------------------
  -- 22:30 UTC is 01:30 of the next day in Kuwait, so the post reserves the
  -- next day of the zone of the profile and not the day of the UTC clock.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES ('d3000000-0000-4000-8000-000000000031', u_lim, ARRAY['facebook'], 'scheduled',
          (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '40 days' + interval '22 hours 30 minutes')::timestamptz);
  ASSERT (SELECT ((reservation_at AT TIME ZONE 'Asia/Kuwait')::date
                 = (reservation_at AT TIME ZONE 'UTC')::date + 1)
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000031'),
    'M41 a post of 22:30 UTC lands on the next day of a zone three hours ahead';
  ASSERT (SELECT public.post_quota_usage(u_lim, (reservation_at AT TIME ZONE 'Asia/Kuwait')::date, 'daily') = 1
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000031'),
    'M42 the bucket of the post is the day of the zone of the profile';
  ASSERT (SELECT public.post_quota_usage(u_lim, (reservation_at AT TIME ZONE 'UTC')::date, 'daily') = 0
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000031'),
    'M43 the day of the UTC clock is not the bucket of the post';

  -- -----------------------------------------------------------------------
  -- The reset of a day, across a daylight-saving change
  -- -----------------------------------------------------------------------
  ASSERT public.post_quota_next_local_midnight('Asia/Kuwait', '2026-12-31')
         = '2026-12-31 21:00:00+00'::timestamptz,
    'M44 the reset of a day is the first instant of the next local day';
  ASSERT public.post_quota_next_local_midnight('America/New_York', '2026-03-07')
         = '2026-03-08 05:00:00+00'::timestamptz,
    'M45 the reset before a daylight-saving change is the local midnight';
  ASSERT public.post_quota_next_local_midnight('America/New_York', '2026-03-08')
         = '2026-03-09 04:00:00+00'::timestamptz,
    'M46 the reset after a daylight-saving change is the local midnight';
  ASSERT public.post_quota_next_local_midnight('America/New_York', '2026-11-01')
         = '2026-11-02 05:00:00+00'::timestamptz,
    'M47 the reset after the end of a daylight-saving change is the local midnight';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$limits$;

-- ===========================================================================
-- N. The TikTok daily cap and the retry admission
-- ===========================================================================
DO $cap$
DECLARE
  u_tt     uuid := 'd1000000-0000-4000-8000-00000000000a';
  u_admin  uuid := 'd1000000-0000-4000-8000-000000000008';
  acct_one uuid := 'd2000000-0000-4000-8000-000000000008';
  acct_two uuid := 'd2000000-0000-4000-8000-000000000009';
  acct_admin uuid := 'd2000000-0000-4000-8000-000000000006';

  v_detail jsonb;
  v_message text;
  v_result jsonb;
  v_today date;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":2}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  v_today := (now() AT TIME ZONE 'UTC')::date;

  -- Two posts of one account are accepted, the third is refused.
  INSERT INTO public.posts (user_id, platforms, status, metadata)
  VALUES (u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));
  INSERT INTO public.posts (user_id, platforms, status, metadata)
  VALUES (u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status, metadata)
    VALUES (u_tt, ARRAY['tiktok'], 'pending',
            jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));
    RAISE EXCEPTION 'N1 the third post of a full account was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_message = MESSAGE_TEXT, v_detail = PG_EXCEPTION_DETAIL;
    ASSERT SQLERRM LIKE 'TIKTOK_DAILY_CAP_EXCEEDED%', 'N1 the third post of a full account is refused';
    ASSERT v_detail ->> 'scope' = 'tiktok_daily', 'N2 the refusal names the TikTok scope';
    ASSERT v_detail ->> 'account_id' = acct_one::text, 'N3 the refusal names the account';
    ASSERT v_detail ->> 'account_handle' = 'cap_one', 'N4 the refusal names the handle of the account';
    ASSERT v_detail ->> 'limit' = '2', 'N5 the refusal names the cap';
    ASSERT v_detail ->> 'used' = '2', 'N6 the refusal names the posts already reserved';
    ASSERT v_detail ->> 'requested' = '1', 'N7 the refusal names the number of posts asked for';
    ASSERT v_detail ->> 'day' = v_today::text, 'N8 the refusal names the day';
    ASSERT v_detail ->> 'timezone' = 'UTC', 'N9 the refusal names the zone';
    ASSERT (v_detail ->> 'resets_at')::timestamptz
             = public.post_quota_next_local_midnight('UTC', v_today),
      'N10 the refusal names the reset of the day';
    ASSERT v_detail -> 'tiktok' -> 0 ->> 'account_id' = acct_one::text,
      'N11 the refusal carries the account';
    ASSERT v_message LIKE '%@cap_one can take 2 posts per day%',
      'N12 the refusal names the handle of the account';
  END;

  -- The cap is a cap of the account: another account of the same user has its
  -- own room.
  INSERT INTO public.posts (user_id, platforms, status, metadata)
  VALUES (u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_two)));

  -- -----------------------------------------------------------------------
  -- An admin does not skip the cap
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (user_id, platforms, status, metadata)
  VALUES (u_admin, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_admin)));
  INSERT INTO public.posts (user_id, platforms, status, metadata)
  VALUES (u_admin, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_admin)));

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status, metadata)
    VALUES (u_admin, ARRAY['tiktok'], 'pending',
            jsonb_build_object('selected_account_ids', jsonb_build_array(acct_admin)));
    RAISE EXCEPTION 'N13 an admin skipped the TikTok cap';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'TIKTOK_DAILY_CAP_EXCEEDED%', 'N13 an admin does not skip the TikTok cap';
  END;

  -- -----------------------------------------------------------------------
  -- The retry admission
  -- -----------------------------------------------------------------------
  -- A retry that adds a destination of a full account is refused, and the
  -- refusal carries the contract of §4.8. The row reserved another account,
  -- so the destination is a new one.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-000000000040', u_tt, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_two)));

  v_result := public.post_admit_retry_targets(
                'd3000000-0000-4000-8000-000000000040', u_tt, ARRAY[acct_one]);

  ASSERT v_result ->> 'status' = 'refused', 'N14 a retry onto a full account is refused';
  ASSERT v_result ->> 'reason' = 'tiktok_daily_cap', 'N15 the refusal names the cap';
  ASSERT (v_result -> 'quota' ->> 'scope') = 'tiktok_daily', 'N16 the refusal names the scope';
  ASSERT (v_result -> 'quota' ->> 'account_id') = acct_one::text, 'N17 the refusal names the account';
  ASSERT (v_result -> 'quota' ->> 'account_handle') = 'cap_one', 'N18 the refusal names the handle';
  ASSERT (v_result -> 'quota' ->> 'limit') = '2', 'N19 the refusal names the cap';
  ASSERT (v_result -> 'quota' ->> 'used') = '2', 'N20 the refusal names the posts already reserved';
  ASSERT (v_result -> 'quota' ->> 'requested') = '1', 'N21 the refusal names the number of destinations';
  ASSERT (v_result -> 'quota' ->> 'day') = v_today::text, 'N22 the refusal names the day';
  ASSERT (v_result -> 'quota' ->> 'resets_at')::timestamptz
           = public.post_quota_next_local_midnight('UTC', v_today),
    'N23 the refusal names the reset of the day';
  ASSERT NOT EXISTS (SELECT 1 FROM public.post_tiktok_retry_additions
                      WHERE post_id = 'd3000000-0000-4000-8000-000000000040'),
    'N24 a refused retry charges no account';

  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$cap$;

-- ===========================================================================
-- O. The claim, the review consent and the allowlist
-- ===========================================================================
DO $claim$
DECLARE
  u_tt     uuid := 'd1000000-0000-4000-8000-00000000000a';
  acct_one uuid := 'd2000000-0000-4000-8000-000000000008';
  acct_two uuid := 'd2000000-0000-4000-8000-000000000009';
  v_result jsonb;
  v_ids uuid[];
  v_due timestamptz;
  v_expected timestamptz;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  -- -----------------------------------------------------------------------
  -- The allowlist of a claim is the union of the accounts the row reserved
  -- and the accounts a retry of it added.
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (id, user_id, platforms, status, metadata, publish_requested_at)
  VALUES ('d3000000-0000-4000-8000-000000000050', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)),
          now() - interval '1 hour');
  INSERT INTO public.post_tiktok_retry_additions (post_id, account_id, reserved_at)
  VALUES ('d3000000-0000-4000-8000-000000000050', acct_two, now());

  -- The request of the row is the one the claim has to expect.
  SELECT publish_requested_at INTO v_expected
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000050';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000050', NULL, false, v_expected);

  ASSERT v_result ->> 'status' = 'claimed', 'O1 the row is claimed: ' || v_result::text;
  SELECT array_agg(x::uuid ORDER BY x::uuid) INTO v_ids
    FROM jsonb_array_elements_text(v_result -> 'tiktok_reserved_account_ids') AS t(x);
  ASSERT v_ids = ARRAY[acct_one, acct_two]::uuid[],
    'O2 the allowlist of the claim is the union of the reserved accounts and the additions';

  -- -----------------------------------------------------------------------
  -- A strict claim of a due schedule may not carry a request
  -- (Appendix A r4805463550).
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (id, user_id, platforms, status, metadata, publish_requested_at)
  VALUES ('d3000000-0000-4000-8000-000000000051', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)),
          now() - interval '1 hour');

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000051', NULL, false, NULL);
  ASSERT v_result ->> 'status' = 'refused', 'O3 a claim without the expected request is refused';
  ASSERT v_result ->> 'reason' = 'request_mismatch',
    'O4 a strict claim of a row that carries a request is refused as a mismatch';

  -- -----------------------------------------------------------------------
  -- The review consent
  --
  -- The guard is off here, so the claim is not the strict one: the consent is
  -- checked the same way on both, and a schedule in the future does not run
  -- into the past-move refusal of the guard.
  -- -----------------------------------------------------------------------
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.media_files (id, user_id, file_path, file_type)
  VALUES ('d5000000-0000-4000-8000-000000000001', u_tt, 'post-quota/review.mp4', 'video');

  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000001', u_tt, acct_one, 1, 'pending_review', 'a review',
     'd5000000-0000-4000-8000-000000000001');

  v_due := now() + interval '1 hour';

  INSERT INTO public.posts
    (id, user_id, caption, platforms, media_file_ids, status, scheduled_at, source, metadata)
  VALUES
    ('d3000000-0000-4000-8000-000000000060', u_tt, 'a review', ARRAY['tiktok'],
     ARRAY['d5000000-0000-4000-8000-000000000001']::uuid[], 'scheduled', v_due, 'tiktok_review',
     jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));

  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode,
     scheduled_at, time_zone, snapshot, consented_at, dispatch_state)
  VALUES
    ('d7000000-0000-4000-8000-000000000001', 'd6000000-0000-4000-8000-000000000001', u_tt,
     acct_one, 1, 'd8000000-0000-4000-8000-000000000001',
     'd3000000-0000-4000-8000-000000000060', 'scheduled', v_due, 'UTC', '{}'::jsonb, now(), 'scheduled');

  -- The consented time does not match the time of the row.
  UPDATE public.tiktok_review_submissions SET scheduled_at = v_due + interval '1 hour'
   WHERE id = 'd7000000-0000-4000-8000-000000000001';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000060', v_due, false, NULL);
  ASSERT v_result ->> 'status' = 'refused', 'O5 a review that does not match its consent is refused';
  ASSERT v_result ->> 'reason' = 'review_consent_mismatch',
    'O6 the refusal of a review names the consent';

  UPDATE public.tiktok_review_submissions SET scheduled_at = v_due
   WHERE id = 'd7000000-0000-4000-8000-000000000001';

  -- The schedule of the row was cleared.
  UPDATE public.posts SET scheduled_at = NULL
   WHERE id = 'd3000000-0000-4000-8000-000000000060';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000060', NULL, false, NULL);
  ASSERT v_result ->> 'reason' = 'review_consent_mismatch',
    'O7 a review whose schedule was cleared is refused as a consent mismatch';

  -- The row targets another account than the consented one.
  UPDATE public.posts
     SET scheduled_at = v_due,
         metadata = jsonb_build_object('selected_account_ids', jsonb_build_array(acct_two))
   WHERE id = 'd3000000-0000-4000-8000-000000000060';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000060', v_due, false, NULL);
  ASSERT v_result ->> 'reason' = 'review_consent_mismatch',
    'O8 a review that targets another account is refused as a consent mismatch';

  -- The consented row is claimed.
  UPDATE public.posts
     SET metadata = jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one))
   WHERE id = 'd3000000-0000-4000-8000-000000000060';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-000000000060', v_due, false, NULL);
  ASSERT v_result ->> 'status' = 'claimed', 'O9 a consented review is claimed: ' || v_result::text;

  -- -----------------------------------------------------------------------
  -- The review submission: the mode decides whether a past time is allowed
  -- (Appendix A r4805463394).
  -- -----------------------------------------------------------------------
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000002', u_tt, acct_one, 1, 'pending_review', 'a past review',
     'd5000000-0000-4000-8000-000000000001');

  v_result := public.tiktok_review_submit(
                u_tt, 'd6000000-0000-4000-8000-000000000002', 1,
                'd8000000-0000-4000-8000-000000000002', 'scheduled',
                now() - interval '1 hour', 'UTC');
  ASSERT v_result ->> 'created' = 'true',
    'O10 a review of a past time is accepted in reservation mode';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000003', u_tt, acct_one, 1, 'pending_review', 'another past review',
     'd5000000-0000-4000-8000-000000000001');

  BEGIN
    PERFORM public.tiktok_review_submit(
                  u_tt, 'd6000000-0000-4000-8000-000000000003', 1,
                  'd8000000-0000-4000-8000-000000000003', 'scheduled',
                  now() - interval '1 hour', 'UTC');
    RAISE EXCEPTION 'O11 a review of a past time was accepted in creation_date mode';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'TIKTOK_REVIEW_SCHEDULE_INVALID%',
      'O11 the baseline rule stands in creation_date mode';
  END;
END
$claim$;

-- ===========================================================================
-- P. The legacy classification and the repair path
-- ===========================================================================
DO $legacy$
DECLARE
  u_c uuid := 'd1000000-0000-4000-8000-000000000004';
  acct_own uuid := 'd2000000-0000-4000-8000-000000000007';
  v_before timestamptz;
  v_after timestamptz;
BEGIN
  -- A legacy row with a malformed marker, a malformed account id, a missing
  -- creation date, and a result row of another user.
  --
  -- The creation-date check of PR 1 is NOT VALID, so a row that predates it
  -- may carry no creation date. The check is taken off for the fixture and put
  -- back in the same transaction, so the fixture is the state the migration
  -- left behind.
  ALTER TABLE public.posts DROP CONSTRAINT posts_created_at_not_null;

  PERFORM set_config('session_replication_role', 'replica', true);

  INSERT INTO public.posts (id, user_id, platforms, status, created_at, metadata)
  VALUES ('d3000000-0000-4000-8000-000000000080', u_c, ARRAY['facebook'], 'pending', now() - interval '3 days',
          jsonb_build_object('retry_request', jsonb_build_object(
            'requested_at', 'not-a-date',
            'account_ids', jsonb_build_array('not-a-uuid'))));

  INSERT INTO public.posts (id, user_id, platforms, status, created_at, metadata)
  VALUES ('d3000000-0000-4000-8000-000000000081', u_c, ARRAY['facebook'], 'pending', NULL, '{}'::jsonb);

  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES ('d3000000-0000-4000-8000-000000000082', u_c, ARRAY['tiktok'], 'completed', now() - interval '3 days');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES ('d3000000-0000-4000-8000-000000000082', 'd2000000-0000-4000-8000-000000000003', 'tiktok', 'success');

  -- The legacy rows above are the state the migration left behind. The rows
  -- below are written with the triggers on, so they carry a reservation the
  -- repair path has to keep.
  PERFORM set_config('session_replication_role', 'origin', true);

  -- A row that is being published, and a queued retry.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, created_at)
  VALUES ('d3000000-0000-4000-8000-000000000090', u_c, ARRAY['facebook'], 'scheduled',
          now() + interval '3 days', now() - interval '3 days');
  UPDATE public.posts SET status = 'processing' WHERE id = 'd3000000-0000-4000-8000-000000000090';
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, created_at, publish_requested_at)
  VALUES ('d3000000-0000-4000-8000-000000000092', u_c, ARRAY['facebook'], 'pending',
          now() + interval '3 days', now() - interval '3 days', now() - interval '2 days');
  UPDATE public.posts SET retry_request_at = publish_requested_at
   WHERE id = 'd3000000-0000-4000-8000-000000000092';

  -- An unscheduled review row, with its submission.
  INSERT INTO public.media_files (id, user_id, file_path, file_type)
  VALUES ('d5000000-0000-4000-8000-000000000002', u_c, 'post-quota/legacy-review.mp4', 'video');
  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000004', u_c, acct_own, 1, 'submitted', 'a review',
     'd5000000-0000-4000-8000-000000000002');
  INSERT INTO public.posts (id, user_id, caption, platforms, status, source, metadata, created_at)
  VALUES ('d3000000-0000-4000-8000-000000000091', u_c, 'a review', ARRAY['tiktok'], 'pending', 'tiktok_review',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_own)),
          now() - interval '2 days');
  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode,
     scheduled_at, time_zone, snapshot, consented_at, dispatch_state)
  VALUES
    ('d7000000-0000-4000-8000-000000000002', 'd6000000-0000-4000-8000-000000000004', u_c,
     acct_own, 1, 'd8000000-0000-4000-8000-000000000002',
     'd3000000-0000-4000-8000-000000000091', 'now', NULL, 'UTC', '{}'::jsonb, now(), 'pending_dispatch');

  ALTER TABLE public.posts
    ADD CONSTRAINT posts_created_at_not_null CHECK (created_at IS NOT NULL) NOT VALID;

  -- -----------------------------------------------------------------------
  -- The touch of the backfill
  -- -----------------------------------------------------------------------
  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = 'd3000000-0000-4000-8000-000000000080';
  ASSERT (SELECT reservation_rule_version = 2 FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000080'),
    'P1 a malformed marker does not abort the classification';
  ASSERT (SELECT coalesce(tiktok_reserved_account_ids, ARRAY[]::uuid[]) = ARRAY[]::uuid[]
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000080'),
    'P2 a malformed account id is not a target';

  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = 'd3000000-0000-4000-8000-000000000081';
  ASSERT (SELECT created_at IS NOT NULL FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000081'),
    'P3 the classification fills a missing creation date';

  -- The touch is idempotent: a second touch changes nothing.
  SELECT reservation_at, created_at INTO v_before, v_after
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000081';
  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = 'd3000000-0000-4000-8000-000000000081';
  ASSERT (SELECT reservation_at IS NOT DISTINCT FROM v_before AND created_at IS NOT DISTINCT FROM v_after
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000081'),
    'P4 the touch of the backfill is idempotent';

  -- The result row of another user is not a target (Appendix A r4805463501).
  UPDATE public.posts SET reservation_rule_version = NULL WHERE id = 'd3000000-0000-4000-8000-000000000082';
  ASSERT (SELECT coalesce(tiktok_reserved_account_ids, ARRAY[]::uuid[]) = ARRAY[]::uuid[]
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000082'),
    'P5 a result row of another user is not a target';

  -- -----------------------------------------------------------------------
  -- The repair path (Appendix A r4805463538)
  -- -----------------------------------------------------------------------
  SELECT reservation_at INTO v_before
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000090';
  PERFORM public.post_repair_reservation('d3000000-0000-4000-8000-000000000090');
  ASSERT (SELECT reservation_at = v_before FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000090'),
    'P6 a row that is being published keeps its reservation';

  SELECT reservation_at INTO v_before
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000092';
  PERFORM public.post_repair_reservation('d3000000-0000-4000-8000-000000000092');
  ASSERT (SELECT reservation_at = v_before FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000092'),
    'P7 a queued retry keeps the day it was reserved for';

  PERFORM public.post_repair_reservation('d3000000-0000-4000-8000-000000000091');
  ASSERT (SELECT reservation_at = created_at FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000091'),
    'P8 an unscheduled review row keeps its creation day';
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_own]::uuid[]
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000091'),
    'P9 a repaired open row reserves the accounts it targets';
END
$legacy$;

-- ===========================================================================
-- Q. The publish request and the partner outbox
-- ===========================================================================
DO $request$
DECLARE
  u_lim uuid := 'd1000000-0000-4000-8000-000000000005';
  v_result jsonb;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  -- The day of the user is full, so a request that moves a post into today is
  -- refused, and the request leaves nothing behind. The post waits on a day of
  -- a later month, so the refusal is the one of the day it moves to and not the
  -- one of the month it leaves.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES ('d3000000-0000-4000-8000-000000000070', u_lim, ARRAY['facebook'], 'scheduled',
          (((now() AT TIME ZONE 'Asia/Kuwait')::date + 60)::text || ' 12:00:00+03')::timestamptz);

  BEGIN
    PERFORM public.request_immediate_publish(
                  'd3000000-0000-4000-8000-000000000070', u_lim);
    RAISE EXCEPTION 'Q1 a request onto a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%', 'Q1 a request onto a full day is refused';
  END;

  ASSERT (SELECT publish_requested_at IS NULL FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000070'),
    'Q2 a refused request leaves no trace';
  ASSERT (SELECT scheduled_at > now() FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000070'),
    'Q3 a refused request leaves the schedule where it was';

  -- The partner create with a schedule writes the outbox row of the schedule.
  -- The deliveries are written per active subscription, so the workspace needs
  -- one that subscribes to the event.
  INSERT INTO public.partner_api_keys
    (id, workspace_id, social_account_id, name, key_prefix, key_hash, scopes)
  VALUES
    ('d9000000-0000-4000-8000-000000000001', 'd4000000-0000-4000-8000-000000000001',
     'd4000000-0000-4000-8000-000000000002', 'post-quota-key', 'pk_test_quota',
     'post-quota-key-hash-fixture',
     ARRAY['posts:write', 'posts:schedule', 'webhooks:manage']);
  INSERT INTO public.partner_webhooks
    (id, workspace_id, created_by_key_id, url, events, secret, secret_version)
  VALUES
    ('da000000-0000-4000-8000-000000000001', 'd4000000-0000-4000-8000-000000000001',
     'd9000000-0000-4000-8000-000000000001', 'https://hooks.example.invalid/post-quota',
     ARRAY['post.scheduled'], 'post-quota-secret-fixture', 1);

  v_result := public.partner_create_post(
                'd4000000-0000-4000-8000-000000000001', NULL,
                'd1000000-0000-4000-8000-000000000002',
                'a scheduled partner post', ARRAY['instagram'], ARRAY[]::uuid[],
                ARRAY['d4000000-0000-4000-8000-000000000002']::uuid[],
                now() + interval '1 day');

  ASSERT (SELECT count(*) FROM public.partner_webhook_deliveries
            WHERE event_type = 'post.scheduled'
              AND payload ->> 'post_id' = 'post_' || (v_result ->> 'id')::text) = 1,
    'Q4 a scheduled partner post writes the outbox row of the schedule';

  -- A cross-tenant pairing is refused, and it writes no post.
  BEGIN
    PERFORM public.partner_create_post(
                  'd4000000-0000-4000-8000-000000000001', NULL,
                  'd1000000-0000-4000-8000-000000000002',
                  'a cross tenant post', ARRAY['instagram'], ARRAY[]::uuid[],
                  ARRAY['d2000000-0000-4000-8000-000000000001']::uuid[], NULL);
    RAISE EXCEPTION 'Q5 a cross tenant partner create was accepted';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE caption = 'a cross tenant post'),
    'Q6 a refused partner create writes no post';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$request$;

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
-- The rows the public transitions need: a failed row, a completed row, a row
-- that is being published, and a row without a status. They are written with
-- the triggers off, exactly as the migration left them.
SELECT set_config('session_replication_role', 'replica', true);
INSERT INTO public.posts (id, user_id, platforms, status) VALUES
  ('d3000000-0000-4000-8000-000000000021', 'd1000000-0000-4000-8000-000000000002', ARRAY['facebook'], 'failed'),
  ('d3000000-0000-4000-8000-000000000022', 'd1000000-0000-4000-8000-000000000002', ARRAY['facebook'], 'completed'),
  ('d3000000-0000-4000-8000-000000000023', 'd1000000-0000-4000-8000-000000000002', ARRAY['facebook'], 'processing'),
  ('d3000000-0000-4000-8000-000000000024', 'd1000000-0000-4000-8000-000000000002', ARRAY['facebook'], NULL);
SELECT set_config('session_replication_role', 'origin', true);

-- A result row of the browser's own post, so that the delete can be tested.
INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
VALUES ('d3000000-0000-4000-8000-000000000009', 'd2000000-0000-4000-8000-000000000003', 'instagram', 'failed');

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
  acct_ig   uuid := 'd2000000-0000-4000-8000-000000000003';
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

  -- The public transitions of test 18: a row that left the open states does
  -- not come back, and a row that is being published is frozen.
  BEGIN
    UPDATE public.posts SET status = 'pending' WHERE id = 'd3000000-0000-4000-8000-000000000021';
    RAISE EXCEPTION 'L16 a failed row went back to pending';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%', 'L16 a failed row may not go back to pending';
  END;

  BEGIN
    UPDATE public.posts SET status = 'pending' WHERE id = 'd3000000-0000-4000-8000-000000000022';
    RAISE EXCEPTION 'L17 a completed row went back to pending';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%', 'L17 a completed row may not go back to pending';
  END;

  BEGIN
    UPDATE public.posts SET status = 'pending' WHERE id = 'd3000000-0000-4000-8000-000000000024';
    RAISE EXCEPTION 'L18 a row without a status got one';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%', 'L18 a row without a status may not get one';
  END;

  BEGIN
    UPDATE public.posts SET scheduled_at = now() + interval '2 days'
     WHERE id = 'd3000000-0000-4000-8000-000000000023';
    RAISE EXCEPTION 'L19 a publishing row changed its time';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%', 'L19 a row that is being published may not change its time';
  END;

  -- A browser may not choose the creation date of a row it creates.
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES ('d3000000-0000-4000-8000-000000000025', u_a, ARRAY['facebook'], 'pending', now() - interval '10 days');
  ASSERT (SELECT created_at > now() - interval '1 minute'
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000025'),
    'L20 the guard overwrites the creation date of a browser insert';

  -- A browser may not write the result rows of a publication, but it may still
  -- delete them (Appendix A r4805463481).
  BEGIN
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_browser, acct_ig, 'instagram', 'success');
    RAISE EXCEPTION 'L21 a browser wrote a result row';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  DELETE FROM public.platform_posts
   WHERE post_id = p_browser AND social_account_id = acct_ig;
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p_browser),
    'L22 a browser may still delete its own result rows';
END
$browser$;

RESET ROLE;

-- The mode goes back to the inert state before the transaction ends.
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

ROLLBACK;

\echo '=== post_quota_reservation: ALL CHECKS PASSED ==='
