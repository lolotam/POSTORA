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
--     r4805463405, r4805463416, r4805463447), and the refusals with the guard
--     off (L26b)
--   M the finite limits (Plan section 5)
--   N the TikTok daily cap and the retry admission, the trusted stamps of
--     an unclassified legacy row (N33-N39), and the released additions of a
--     failed post (N40-N44)
--   O the claim, the review consent, the allowlist and the log of every
--     refusal (O15-O19)
--   P the legacy classification, the repair path and its refusal logs (P6b,
--     P7b, P10-P11b)
--   Q the publish request (including refusal logs Q3b-Q3c) and the partner outbox
--
-- The sections A to K are the server-side cases of one block; M to Q are
-- blocks of their own, and L is the browser block at the end of the file.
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
  ('d1000000-0000-4000-8000-00000000000a', 'post-quota-j@example.invalid'),
  -- k: the user of the one-free-slot case (test 10). Two posts a day and no
  -- monthly limit, so the daily scope is the only one that can refuse.
  ('d1000000-0000-4000-8000-00000000000b', 'post-quota-k@example.invalid'),
  -- l: the user of the serialization cases. Its quota row is written again
  -- with a sentinel date, so an assertion can tell a write from a no-write.
  ('d1000000-0000-4000-8000-00000000000c', 'post-quota-l@example.invalid'),
  -- m: the user of the inert case.
  ('d1000000-0000-4000-8000-00000000000d', 'post-quota-m@example.invalid');

INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES
  ('d1000000-0000-4000-8000-000000000005', 2, 4, -1),
  ('d1000000-0000-4000-8000-000000000006', 30, -1, -1),
  ('d1000000-0000-4000-8000-000000000007', -1, 3, -1),
  ('d1000000-0000-4000-8000-000000000008', 2, 4, -1),
  ('d1000000-0000-4000-8000-00000000000a', 30, -1, -1),
  ('d1000000-0000-4000-8000-00000000000b', 2, -1, -1),
  ('d1000000-0000-4000-8000-00000000000c', -1, -1, -1),
  ('d1000000-0000-4000-8000-00000000000d', -1, -1, -1)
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

-- The user of the one-free-slot case shares the zone of the other finite
-- cases, so the day of a statement and the day of the profile are one.
UPDATE public.profiles SET preferred_timezone = 'Asia/Kuwait'
 WHERE id = 'd1000000-0000-4000-8000-00000000000b';

INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
VALUES
  ('d2000000-0000-4000-8000-000000000004', 'd1000000-0000-4000-8000-000000000005', 'tiktok', 'tt-4', 'kuwait_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000005', 'd1000000-0000-4000-8000-000000000005', 'tiktok', 'tt-5', 'kuwait_two', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000006', 'd1000000-0000-4000-8000-000000000008', 'tiktok', 'tt-6', 'admin_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000008', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-8', 'cap_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000009', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-9', 'cap_two', 'fixture-token', true),
  -- The third account of the cap user: a full account that is NOT an original
  -- destination of a retry, so the cap refuses it.
  ('d2000000-0000-4000-8000-00000000000a', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-10', 'cap_three', 'fixture-token', true),
  -- The account of the edit case: its day is full, and the edit of a post of
  -- that day must not touch the quota row.
  ('d2000000-0000-4000-8000-00000000000b', 'd1000000-0000-4000-8000-00000000000c', 'tiktok', 'tt-11', 'edit_one', 'fixture-token', true),
  -- The two accounts of the inert case: the retry adds the second one, so the
  -- reservation mode WOULD lock and write the quota row.
  ('d2000000-0000-4000-8000-00000000000c', 'd1000000-0000-4000-8000-00000000000d', 'tiktok', 'tt-12', 'inert_one', 'fixture-token', true),
  ('d2000000-0000-4000-8000-00000000000d', 'd1000000-0000-4000-8000-00000000000d', 'tiktok', 'tt-13', 'inert_two', 'fixture-token', true),
  -- The fresh accounts of the cap user: their day is empty, so the refusal
  -- cases of the O block have a destination that is not full.
  ('d2000000-0000-4000-8000-000000000011', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-17', 'claim_fresh', 'fixture-token', true),
  ('d2000000-0000-4000-8000-000000000012', 'd1000000-0000-4000-8000-00000000000a', 'tiktok', 'tt-18', 'claim_fresh_two', 'fixture-token', true);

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

  -- =========================================================================
  -- C. The status rules of section 4.3 (tests 6, 7)
  -- =========================================================================
  -- A failed row keeps its reservation, and stops counting. The row is
  -- created as scheduled and then fails: rule 1 leaves the reservation where
  -- it was, so a later retry re-occupies it.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_failed, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'failed' WHERE id = p_failed;
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_failed),
    'C1 a failed row keeps its reservation';

  -- A processing row with no result stays counted.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_processing, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  UPDATE public.posts SET status = 'processing' WHERE id = p_processing;
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = p_processing),
    'C2 a processing row keeps its reservation';

  -- A delete frees the slot.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_delete, u_a, ARRAY['facebook'], 'scheduled', now() + interval '3 days');
  DELETE FROM public.posts WHERE id = p_delete;
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE id = p_delete),
    'C3 a delete frees the slot';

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

  -- The negative of the settlement: once the targets of a settled row are
  -- proven, they are frozen. A server write that names another account does
  -- not change them: the settlement exception is a NULL to value transition,
  -- and a value to value transition is not one.
  UPDATE public.posts SET tiktok_reserved_account_ids = ARRAY[acct_tt1]::uuid[] WHERE id = p_settled;
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_tt2]::uuid[]
            FROM public.posts WHERE id = p_settled),
    'G4 a settled row keeps its proven targets against a server write';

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
  u_slot  uuid := 'd1000000-0000-4000-8000-00000000000b';

  v_detail jsonb;
  v_message text;
  v_today date;
  v_utc_today date;
  v_30x_month date;
  v_tomorrow date;
  v_slot_day date;
  v_monthly_before integer;
  v_i integer;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  v_today := (now() AT TIME ZONE 'Asia/Kuwait')::date;
  v_utc_today := (now() AT TIME ZONE 'UTC')::date;
  v_tomorrow := v_today + 1;
  v_slot_day := v_today + 2;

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
  v_30x_month := (date_trunc('month', v_utc_today::timestamp) + interval '1 month')::date;
  FOR v_i IN 1..30 LOOP
    INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
    VALUES (u_30x, ARRAY['facebook'], 'scheduled',
            (v_30x_month + time '12:00') AT TIME ZONE 'UTC');
  END LOOP;

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
    VALUES (u_30x, ARRAY['facebook'], 'scheduled',
            (v_30x_month + time '12:00') AT TIME ZONE 'UTC');
    RAISE EXCEPTION 'M27 the thirty-first post of a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%', 'M27 the thirty-first post of a full day is refused';
  END;

  -- The month now holds thirty posts and the monthly limit is unlimited: the
  -- post on its second UTC day is accepted, so the monthly scope was skipped.
  INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
  VALUES (u_30x, ARRAY['facebook'], 'scheduled',
          ((v_30x_month + 1) + time '12:00') AT TIME ZONE 'UTC');
  ASSERT (SELECT public.post_quota_usage(u_30x, v_30x_month, 'monthly')) = 31,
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
  -- The user of this case allows two posts a day and has no monthly limit, so
  -- the daily scope is the only one that can refuse. The day it moves onto
  -- holds ONE of the two posts it allows, so it has exactly one free slot,
  -- and the statement asks for two: the whole statement is refused and
  -- neither post moves.
  INSERT INTO public.posts (user_id, platforms, status, scheduled_at)
  VALUES (u_slot, ARRAY['facebook'], 'scheduled',
          (v_slot_day::text || ' 12:00:00+03')::timestamptz);
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_slot, ARRAY['facebook'], 'pending');
  INSERT INTO public.posts (user_id, platforms, status)
  VALUES (u_slot, ARRAY['facebook'], 'pending');

  -- The monthly usage BEFORE the statement. The sibling scope of a refusal
  -- reports the count that was reserved before the statement, so the refusal
  -- can be compared with the count of that moment and not with the count that
  -- includes the rows the statement tried to add.
  SELECT public.post_quota_usage(u_slot, v_slot_day, 'monthly') INTO v_monthly_before;

  BEGIN
    UPDATE public.posts
       SET scheduled_at = (v_slot_day::text || ' 16:00:00+03')::timestamptz
     WHERE user_id = u_slot
       AND status = 'pending'
       AND scheduled_at IS NULL;
    RAISE EXCEPTION 'M36 a bulk reschedule onto a day with one free slot was accepted';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%',
      'M36 a bulk reschedule onto a day with one free slot is refused';
    ASSERT v_detail ->> 'requested' = '2',
      'M36a the refusal names the number of posts the statement asked for';
    ASSERT v_detail -> 'daily' ->> 'used' = '1',
      'M36b the refusal counts the posts the day held before the statement';
    ASSERT v_detail -> 'monthly' ->> 'used' = v_monthly_before::text,
      'M36c the sibling scope counts the month before the statement';
  END;

  ASSERT (SELECT public.post_quota_usage(u_slot, v_today, 'daily')) = 2,
    'M37 a refused bulk reschedule leaves every post where it was';
  ASSERT (SELECT public.post_quota_usage(u_slot, v_slot_day, 'daily')) = 1,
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

  -- -----------------------------------------------------------------------
  -- The reset of a day, on the two zones whose midnight is not always the
  -- midnight of the calendar.
  --
  -- Havana repeats its midnight: the clock goes back to 00:00 on the first
  -- Sunday of November, so the day of the change begins at 00:00 of the
  -- summer offset and the same wall clock reads 00:00 again an hour later.
  -- Havana skips its midnight too: the clock goes forward to 01:00 on the
  -- second Sunday of March, so that day has no 00:00 at all.
  --
  -- Cairo skips its midnight in April, on the same rule, and repeats the
  -- hour before its midnight in October.
  --
  -- The answer is always the FIRST instant whose local date is after the day
  -- of the bucket, so a repeated midnight resolves to the first of the two, a
  -- skipped midnight resolves to the instant the day really begins, and an
  -- ordinary midnight resolves to itself.
  -- -----------------------------------------------------------------------
  ASSERT public.post_quota_next_local_midnight('America/Havana', '2026-10-31')
         = '2026-11-01 04:00:00+00'::timestamptz,
    'M48 the reset before a repeated midnight is the first midnight of the next day';
  ASSERT public.post_quota_next_local_midnight('America/Havana', '2026-11-01')
         = '2026-11-02 05:00:00+00'::timestamptz,
    'M49 the reset after a repeated midnight is the local midnight';
  ASSERT public.post_quota_next_local_midnight('America/Havana', '2026-03-07')
         = '2026-03-08 05:00:00+00'::timestamptz,
    'M50 the reset before a skipped midnight is the instant the day begins';
  ASSERT public.post_quota_next_local_midnight('America/Havana', '2026-03-08')
         = '2026-03-09 04:00:00+00'::timestamptz,
    'M51 the reset after a skipped midnight is the local midnight';
  -- Cairo skips its midnight of 2026-04-24: the last Friday of April, the
  -- clock jumps from 23:59 to 01:00. The day 2026-04-24 therefore begins at
  -- 01:00 +03, which is 2026-04-23 22:00 UTC, and the day after it begins at
  -- the ordinary 00:00 +03 of 2026-04-25, which is 2026-04-24 21:00 UTC.
  ASSERT public.post_quota_next_local_midnight('Africa/Cairo', '2026-04-23')
         = '2026-04-23 22:00:00+00'::timestamptz,
    'M52 the reset before a skipped midnight is the instant the day begins';
  ASSERT public.post_quota_next_local_midnight('Africa/Cairo', '2026-04-24')
         = '2026-04-24 21:00:00+00'::timestamptz,
    'M53 the reset after a skipped midnight is the local midnight';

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
  u_a      uuid := 'd1000000-0000-4000-8000-000000000002';
  u_edit   uuid := 'd1000000-0000-4000-8000-00000000000c';
  u_inert  uuid := 'd1000000-0000-4000-8000-00000000000d';
  acct_one uuid := 'd2000000-0000-4000-8000-000000000008';
  acct_two uuid := 'd2000000-0000-4000-8000-000000000009';
  acct_three uuid := 'd2000000-0000-4000-8000-00000000000a';
  acct_edit uuid := 'd2000000-0000-4000-8000-00000000000b';
  acct_inert_one uuid := 'd2000000-0000-4000-8000-00000000000c';
  acct_inert_two uuid := 'd2000000-0000-4000-8000-00000000000d';
  acct_admin uuid := 'd2000000-0000-4000-8000-000000000006';

  p_edit_one uuid := 'd3000000-0000-4000-8000-0000000000a1';
  p_edit_two uuid := 'd3000000-0000-4000-8000-0000000000a2';
  p_retry_ok uuid := 'd3000000-0000-4000-8000-0000000000a3';
  p_retry_new uuid := 'd3000000-0000-4000-8000-0000000000a4';
  p_claim_ok uuid := 'd3000000-0000-4000-8000-0000000000a5';
  p_claim_new uuid := 'd3000000-0000-4000-8000-0000000000a6';
  p_inert uuid := 'd3000000-0000-4000-8000-0000000000a7';
  p_settled_failed uuid := 'd3000000-0000-4000-8000-0000000000a8';
  p_settled_done uuid := 'd3000000-0000-4000-8000-0000000000a9';
  p_queued_marker uuid := 'd3000000-0000-4000-8000-0000000000aa';
  claim_one uuid := 'da000000-0000-4000-8000-0000000000a1';
  claim_two uuid := 'da000000-0000-4000-8000-0000000000a2';

  v_detail jsonb;
  v_message text;
  v_result jsonb;
  v_today date;
  v_is_retry boolean;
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

  -- -----------------------------------------------------------------------
  -- An edit of a post of a full TikTok day
  -- -----------------------------------------------------------------------
  -- The day of the account of the edit is full. The edit of the caption of
  -- one of its posts changes no bucket, so the admission has nothing to
  -- check and nothing to lock: the quota row of the user is not written.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_edit_one, u_edit, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_edit)));
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_edit_two, u_edit, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_edit)));

  -- The quota row is written again with a sentinel date, so the assertion
  -- below is about the value itself: the trigger of the column overwrites
  -- any sentinel a plain UPDATE tried to write, and now() is the same
  -- instant in every statement of one transaction.
  DELETE FROM public.user_quotas WHERE user_id = u_edit;
  INSERT INTO public.user_quotas (user_id, updated_at, max_posts_per_day, max_posts_per_month)
  VALUES (u_edit, '2000-01-01 00:00:00+00', -1, -1);

  UPDATE public.posts SET caption = 'an edited caption' WHERE id = p_edit_one;

  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_edit),
    'N25 an edit of a full TikTok day does not bump the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_edit),
    'N25b an edit of a full TikTok day does not lock the quota row';

  -- The control: an edit that DOES move a post to another day changes a
  -- bucket, so the admission writes the quota row. The two assertions above
  -- are about the edit and not about a row that is never written.
  UPDATE public.posts
     SET scheduled_at = now() + interval '2 days'
   WHERE id = p_edit_two;
  ASSERT (SELECT updated_at <> '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_edit),
    'N25c an edit that moves a post to another day writes the quota row';

  -- -----------------------------------------------------------------------
  -- The retry admission on a full TikTok day
  -- -----------------------------------------------------------------------
  -- The third account of the cap user is full as well. A retry that keeps an
  -- original destination is allowed: the original destination is exempt. A
  -- retry that adds a full account is refused, and the refusal names the cap
  -- and the number of destinations it asked for.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000b1', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_three)));
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000b2', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_three)));

  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_retry_ok, u_tt, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_retry_new, u_tt, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));

  v_result := public.request_post_retry(p_retry_ok, u_tt, ARRAY[acct_one]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N26 a retry onto an original destination of a full day is allowed';
  ASSERT v_result -> 'account_ids' = to_jsonb(ARRAY[acct_one]),
    'N26b the retry keeps its original destination';

  v_result := public.request_post_retry(p_retry_new, u_tt, ARRAY[acct_three]);
  ASSERT v_result ->> 'status' = 'refused',
    'N26c a retry onto a new full destination is refused';
  ASSERT v_result ->> 'reason' = 'tiktok_daily_cap',
    'N26d the refusal of the retry names the cap';
  ASSERT v_result -> 'quota' ->> 'requested' = '1',
    'N26e the refusal of the retry names the number of destinations asked for';

  -- The same two answers from the claim of an action lease.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_claim_ok, u_tt, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_claim_new, u_tt, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));
  UPDATE public.posts
     SET action_claim_id = claim_one, action_claimed_at = now()
   WHERE id = p_claim_ok;
  UPDATE public.posts
     SET action_claim_id = claim_two, action_claimed_at = now()
   WHERE id = p_claim_new;

  v_result := public.claim_post_action_processing(
                p_claim_ok, u_tt, claim_one, ARRAY[acct_one]);
  ASSERT v_result ->> 'status' = 'claimed',
    'N26f the claim of an action lease onto an original destination is allowed';

  v_result := public.claim_post_action_processing(
                p_claim_new, u_tt, claim_two, ARRAY[acct_three]);
  ASSERT v_result ->> 'status' = 'refused',
    'N26g the claim of an action lease onto a new full destination is refused';
  ASSERT v_result ->> 'reason' = 'tiktok_daily_cap',
    'N26h the refusal of the claim names the cap';
  ASSERT v_result -> 'quota' ->> 'requested' = '1',
    'N26i the refusal of the claim names the number of destinations asked for';

  -- -----------------------------------------------------------------------
  -- The inert mode
  -- -----------------------------------------------------------------------
  -- The retry adds a destination that is NOT an original one, so the
  -- reservation mode would lock the quota row and write it. The inert mode
  -- does neither: the cap is not enforced there.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_inert, u_inert, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_inert_one)));
  DELETE FROM public.user_quotas WHERE user_id = u_inert;
  INSERT INTO public.user_quotas (user_id, updated_at, max_posts_per_day, max_posts_per_month)
  VALUES (u_inert, '2000-01-01 00:00:00+00', -1, -1);

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  v_result := public.post_admit_retry_targets(p_inert, u_inert, ARRAY[acct_inert_two]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N27 an inert retry onto a new destination is accepted';
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_inert),
    'N27b an inert retry does not bump the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_inert),
    'N27c an inert retry does not lock the quota row';

  -- The control: the SAME retry in the reservation mode locks the quota row
  -- and writes it, so the two assertions above are about the mode and not
  -- about a retry that never had anything to do.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000c2', u_inert, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_inert_one)));

  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  v_result := public.post_admit_retry_targets('d3000000-0000-4000-8000-0000000000c2',
                                             u_inert, ARRAY[acct_inert_two]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N27d a retry in the reservation mode is accepted';
  ASSERT (SELECT updated_at <> '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_inert),
    'N27e a retry in the reservation mode writes the quota row';
  ASSERT (SELECT xmax::text <> '0' FROM public.user_quotas WHERE user_id = u_inert),
    'N27f a retry in the reservation mode locks the quota row';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  -- -----------------------------------------------------------------------
  -- The shape of the cap setting
  -- -----------------------------------------------------------------------
  -- A bad edit of the setting must never take the admission down: a float
  -- and a number in scientific notation are not plain integers, so the limit
  -- falls back to the default of 10.
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":10.5}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
  ASSERT (public.post_tiktok_daily_cap_setting() ->> 'limit') = '10',
    'N28 a fractional cap falls back to the default';
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":1e50}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
  ASSERT (public.post_tiktok_daily_cap_setting() ->> 'limit') = '10',
    'N29 a cap in scientific notation falls back to the default';
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":2}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  -- -----------------------------------------------------------------------
  -- The queued-retry predicate
  -- -----------------------------------------------------------------------
  -- A settled row is not a queued retry, whatever its attempt identity says.
  -- The compute trigger clears the identity of a settled row, so the two rows
  -- are written with the triggers off, exactly as the migration left them.
  PERFORM set_config('session_replication_role', 'replica', true);
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, retry_request_at)
  VALUES (p_settled_failed, u_a, ARRAY['facebook'], 'failed',
          now() - interval '1 hour', now() - interval '1 hour');
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, retry_request_at)
  VALUES (p_settled_done, u_a, ARRAY['facebook'], 'completed',
          now() - interval '1 hour', now() - interval '1 hour');
  -- The positive: a pending row whose attempt identity equals its request IS
  -- a queued retry. The request of a row is stamped by the server, so the two
  -- columns are written here as well.
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, retry_request_at)
  VALUES (p_queued_marker, u_a, ARRAY['facebook'], 'pending',
          now() - interval '1 hour', now() - interval '1 hour');
  PERFORM set_config('session_replication_role', 'origin', true);

  SELECT public.publish_request_is_retry(p) INTO v_is_retry
    FROM public.posts p WHERE id = p_settled_failed;
  ASSERT v_is_retry = false,
    'N30 a failed row is not a queued retry';
  SELECT public.publish_request_is_retry(p) INTO v_is_retry
    FROM public.posts p WHERE id = p_settled_done;
  ASSERT v_is_retry = false,
    'N31 a completed row is not a queued retry';
  SELECT public.publish_request_is_retry(p) INTO v_is_retry
    FROM public.posts p WHERE id = p_queued_marker;
  ASSERT v_is_retry = true,
    'N32 a pending row with the attempt identity is a queued retry';

  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$cap$;

-- ===========================================================================
-- N (continued). The trusted stamps of an unclassified legacy row
--
-- Between the schema deployment and the end of the backfill, a row the
-- backfill has not reached yet (reservation_rule_version IS NULL) carries no
-- frozen TikTok targets, and the evidence that would prove them -- the failed
-- platform_posts rows -- is still on the table.
--
-- A trusted retry of such a row DELETES that evidence before it stamps the
-- row. If the row were classified after the deletion, the attempt identity
-- would be wiped, the original day would be lost and the recovered TikTok
-- accounts would be gone: the row would be charged to the day of the retry
-- for a publication that belongs to an earlier one.
--
-- The three cases below are the three ways a trusted retry reaches such a
-- row: the retry RPC, the claim of an action lease, and a direct server
-- UPDATE.
-- ===========================================================================
DO $legacy_retry$
DECLARE
  u_a      uuid := 'd1000000-0000-4000-8000-000000000002';
  acct_tt  uuid := 'd2000000-0000-4000-8000-000000000001';
  p_retry  uuid := 'd3000000-0000-4000-8000-0000000000d1';
  p_claim  uuid := 'd3000000-0000-4000-8000-0000000000d2';
  p_direct uuid := 'd3000000-0000-4000-8000-0000000000d3';
  claim_legacy uuid := 'da000000-0000-4000-8000-0000000000d1';
  v_result jsonb;
  v_created timestamptz;
  v_ts timestamptz := now();
  v_is_retry boolean;
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  -- The three rows are the state the migration left behind: they have never
  -- been computed, so the triggers are off while they are written and the
  -- rule version stays NULL.
  v_created := now() - interval '4 days';

  PERFORM set_config('session_replication_role', 'replica', true);
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES (p_retry, u_a, ARRAY['tiktok'], 'failed', v_created);
  INSERT INTO public.posts (id, user_id, platforms, status, created_at,
                            action_claim_id, action_claimed_at)
  VALUES (p_claim, u_a, ARRAY['tiktok'], 'failed', v_created,
          claim_legacy, now());
  INSERT INTO public.posts (id, user_id, platforms, status, created_at)
  VALUES (p_direct, u_a, ARRAY['tiktok'], 'failed', v_created);
  PERFORM set_config('session_replication_role', 'origin', true);

  -- The evidence of each row: a failed TikTok publish and NOTHING else. No
  -- row of the retry additions: the row has never been retried.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_retry, acct_tt, 'tiktok', 'failed'),
         (p_claim, acct_tt, 'tiktok', 'failed'),
         (p_direct, acct_tt, 'tiktok', 'failed');

  ASSERT (SELECT count(*) FROM public.post_tiktok_retry_additions
            WHERE post_id IN (p_retry, p_claim, p_direct)) = 0,
    'N32b no row of the fixtures carries an addition of a retry';

  -- -----------------------------------------------------------------------
  -- The retry RPC
  -- -----------------------------------------------------------------------
  v_result := public.request_post_retry(p_retry, u_a);

  ASSERT v_result ->> 'status' = 'accepted',
    'N33 the retry of an unclassified row is accepted: ' || v_result::text;
  ASSERT (SELECT retry_request_at IS NOT NULL
             AND retry_request_at = publish_requested_at
            FROM public.posts WHERE id = p_retry),
    'N33b the retry of an unclassified row carries its attempt identity';
  SELECT public.publish_request_is_retry(p) INTO v_is_retry
    FROM public.posts p WHERE id = p_retry;
  ASSERT v_is_retry = true,
    'N33c the retry of an unclassified row is a queued retry';

  ASSERT (SELECT reservation_at = v_created
            FROM public.posts WHERE id = p_retry),
    'N34 the retry of an unclassified row keeps the day the row was created on';

  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_tt]::uuid[]
            FROM public.posts WHERE id = p_retry),
    'N35 the retry of an unclassified row recovers the TikTok account of the deleted evidence';

  ASSERT (SELECT count(*) FROM public.post_tiktok_retry_additions
            WHERE post_id = p_retry AND account_id = acct_tt) = 0,
    'N36 the retry of an unclassified row charges no account: the recovered one is an original destination';

  -- The control: the evidence really is gone, so the recovery above could not
  -- have read it after the deletion.
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p_retry),
    'N36b the failed result row is deleted by the retry';

  -- -----------------------------------------------------------------------
  -- The claim of an action lease
  -- -----------------------------------------------------------------------
  v_result := public.claim_post_action_processing(p_claim, u_a, claim_legacy, ARRAY[acct_tt]);

  ASSERT v_result ->> 'status' = 'claimed',
    'N37 the claim of an unclassified row is accepted: ' || v_result::text;
  ASSERT (v_result ->> 'reservation_at')::timestamptz = v_created,
    'N37b the claim of an unclassified row keeps the day the row was created on';

  ASSERT (v_result -> 'tiktok_reserved_account_ids') @> to_jsonb(ARRAY[acct_tt]),
    'N38 the claim of an unclassified row recovers the TikTok account of the row';

  -- -----------------------------------------------------------------------
  -- The direct server write
  --
  -- The single statement a server would write when it queues a retry
  -- itself. The browser cannot reach it: the guard pins the attempt identity
  -- of a public write.
  -- -----------------------------------------------------------------------
  UPDATE public.posts
     SET status = 'pending',
         publish_requested_at = v_ts,
         retry_request_at = v_ts
   WHERE id = p_direct;

  ASSERT (SELECT retry_request_at = v_ts
            FROM public.posts WHERE id = p_direct),
    'N39 the direct write of an unclassified row keeps the attempt identity it named';
  ASSERT (SELECT reservation_at = v_created
            FROM public.posts WHERE id = p_direct),
    'N39b the direct write of an unclassified row keeps the day the row was created on';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$legacy_retry$;

-- ===========================================================================
-- N (continued 2). The released additions of a failed post
--
-- §4.8 releases the addition of a retry when the post ends failed. A retry
-- that does not select that destination again must not leave the addition
-- behind: the row would go on counting the destination against the daily cap,
-- and the claim would go on allowing it.
--
-- The cases below are the two halves of that rule. A destination that was
-- never published is released, and a destination that WAS published keeps its
-- addition, because that addition is the evidence of the publication and the
-- day of that publication may not be spent twice.
-- ===========================================================================
DO $released$
DECLARE
  u_rel uuid := 'd1000000-0000-4000-8000-00000000000e';
  acct_rel_a uuid := 'd2000000-0000-4000-8000-00000000000e';
  acct_rel_b uuid := 'd2000000-0000-4000-8000-00000000000f';
  p_rel uuid := 'd3000000-0000-4000-8000-0000000000e1';
  p_rel2 uuid := 'd3000000-0000-4000-8000-0000000000e2';
  v_result jsonb;
  v_today date;
  v_expected timestamptz;
  v_ids uuid[];
BEGIN
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  v_today := (now() AT TIME ZONE 'UTC')::date;

  INSERT INTO auth.users (id, email)
  VALUES ('d1000000-0000-4000-8000-00000000000e', 'post-quota-n@example.invalid');

  INSERT INTO public.user_quotas
    (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
  VALUES ('d1000000-0000-4000-8000-00000000000e', -1, -1, -1)
  ON CONFLICT (user_id) DO UPDATE SET
    max_posts_per_day = EXCLUDED.max_posts_per_day,
    max_posts_per_month = EXCLUDED.max_posts_per_month,
    max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES
    ('d2000000-0000-4000-8000-00000000000e', 'd1000000-0000-4000-8000-00000000000e',
     'tiktok', 'tt-14', 'released_one', 'fixture-token', true),
    ('d2000000-0000-4000-8000-00000000000f', 'd1000000-0000-4000-8000-00000000000e',
     'tiktok', 'tt-15', 'released_two', 'fixture-token', true);

  -- -----------------------------------------------------------------------
  -- The retry that adds a destination
  -- -----------------------------------------------------------------------
  -- The post: a TikTok post of the first account that ends failed.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_rel, u_rel, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_rel_a)));
  UPDATE public.posts SET status = 'failed' WHERE id = p_rel;

  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_rel_a]::uuid[]
            FROM public.posts WHERE id = p_rel),
    'N40a the failed post keeps its original TikTok destination';

  v_result := public.request_post_retry(p_rel, u_rel, ARRAY[acct_rel_a, acct_rel_b]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N40b the retry that adds a destination is accepted: ' || v_result::text;

  ASSERT EXISTS (SELECT 1 FROM public.post_tiktok_retry_additions
                  WHERE post_id = p_rel AND account_id = acct_rel_b),
    'N40c the retry records the destination it added';

  ASSERT public.post_tiktok_daily_usage(u_rel, acct_rel_b, v_today) = 1,
    'N40d the added destination is counted against the day';

  -- The retry fails completely: the post is failed again and both results are
  -- failed. The addition of the added destination is released with the failed
  -- post, so the day of that destination is free again.
  UPDATE public.posts SET status = 'failed' WHERE id = p_rel;
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_rel, acct_rel_a, 'tiktok', 'failed'),
         (p_rel, acct_rel_b, 'tiktok', 'failed');

  ASSERT public.post_tiktok_daily_usage(u_rel, acct_rel_b, v_today) = 0,
    'N40e the failed retry releases the day of the added destination';

  -- -----------------------------------------------------------------------
  -- The retry that does not select the added destination again
  -- -----------------------------------------------------------------------
  v_result := public.request_post_retry(p_rel, u_rel, ARRAY[acct_rel_a]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N40f the retry that selects the original destination alone is accepted: ' || v_result::text;

  ASSERT NOT EXISTS (SELECT 1 FROM public.post_tiktok_retry_additions
                      WHERE post_id = p_rel AND account_id = acct_rel_b),
    'N40 the addition of the destination that was not selected again is released';

  ASSERT public.post_tiktok_daily_usage(u_rel, acct_rel_b, v_today) = 0,
    'N41 the released destination does not count the post against the day';

  SELECT publish_requested_at INTO v_expected FROM public.posts WHERE id = p_rel;
  v_result := public.claim_post_processing(p_rel, NULL, false, v_expected);
  ASSERT v_result ->> 'status' = 'claimed',
    'N41a the post of the second retry is claimed: ' || v_result::text;
  SELECT array_agg(x::uuid ORDER BY x::uuid) INTO v_ids
    FROM jsonb_array_elements_text(v_result -> 'tiktok_reserved_account_ids') AS t(x);
  ASSERT v_ids = ARRAY[acct_rel_a]::uuid[],
    'N42 the allowlist of the claim holds the original destination alone';

  -- -----------------------------------------------------------------------
  -- The control: a destination that was published keeps its addition
  -- -----------------------------------------------------------------------
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES (p_rel2, u_rel, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_rel_a)));
  UPDATE public.posts SET status = 'failed' WHERE id = p_rel2;

  v_result := public.request_post_retry(p_rel2, u_rel, ARRAY[acct_rel_a, acct_rel_b]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N43a the retry of the second post that adds a destination is accepted: ' || v_result::text;

  -- The second destination was published, the first one failed.
  UPDATE public.posts SET status = 'failed' WHERE id = p_rel2;
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_rel2, acct_rel_a, 'tiktok', 'failed'),
         (p_rel2, acct_rel_b, 'tiktok', 'success');

  v_result := public.request_post_retry(p_rel2, u_rel, ARRAY[acct_rel_a]);
  ASSERT v_result ->> 'status' = 'accepted',
    'N43b the retry of the second post that selects the original destination is accepted: '
      || v_result::text;

  ASSERT EXISTS (SELECT 1 FROM public.post_tiktok_retry_additions
                  WHERE post_id = p_rel2 AND account_id = acct_rel_b),
    'N43 the addition of the published destination is kept';

  ASSERT public.post_tiktok_daily_usage(u_rel, acct_rel_b, v_today) = 1,
    'N44 the published destination still counts the post against the day';

  SELECT publish_requested_at INTO v_expected FROM public.posts WHERE id = p_rel2;
  v_result := public.claim_post_processing(p_rel2, NULL, false, v_expected);
  ASSERT v_result ->> 'status' = 'claimed',
    'N44a the post of the second retry is claimed: ' || v_result::text;
  SELECT array_agg(x::uuid ORDER BY x::uuid) INTO v_ids
    FROM jsonb_array_elements_text(v_result -> 'tiktok_reserved_account_ids') AS t(x);
  ASSERT v_ids = ARRAY[acct_rel_a, acct_rel_b]::uuid[],
    'N44b the allowlist of the claim holds the published destination';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
END
$released$;

-- ===========================================================================
-- O. The claim, the review consent and the allowlist
-- ===========================================================================
DO $claim$
DECLARE
  u_tt     uuid := 'd1000000-0000-4000-8000-00000000000a';
  acct_one uuid := 'd2000000-0000-4000-8000-000000000008';
  acct_two uuid := 'd2000000-0000-4000-8000-000000000009';
  acct_fresh uuid := 'd2000000-0000-4000-8000-000000000011';
  acct_fresh_two uuid := 'd2000000-0000-4000-8000-000000000012';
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

  -- -----------------------------------------------------------------------
  -- The immediate review: the dispatch state of the submission decides
  -- -----------------------------------------------------------------------
  -- An immediate review is dispatchable while its dispatch runs: the dispatch
  -- sets the state to 'dispatching' before it calls the publisher, so the
  -- claim of a row whose dispatch is under way must not be refused.
  INSERT INTO public.media_files (id, user_id, file_path, file_type)
  VALUES ('d5000000-0000-4000-8000-000000000003', u_tt, 'post-quota/review-now.mp4', 'video');

  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000006', u_tt, acct_one, 1, 'pending_review',
     'an immediate review', 'd5000000-0000-4000-8000-000000000003');

  INSERT INTO public.posts
    (id, user_id, caption, platforms, media_file_ids, status, source, metadata)
  VALUES
    ('d3000000-0000-4000-8000-0000000000b4', u_tt, 'an immediate review', ARRAY['tiktok'],
     ARRAY['d5000000-0000-4000-8000-000000000003']::uuid[], 'pending', 'tiktok_review',
     jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));

  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode,
     scheduled_at, time_zone, snapshot, consented_at, dispatch_state)
  VALUES
    ('d7000000-0000-4000-8000-000000000004', 'd6000000-0000-4000-8000-000000000006', u_tt,
     acct_one, 1, 'd8000000-0000-4000-8000-000000000006',
     'd3000000-0000-4000-8000-0000000000b4', 'now', NULL, 'UTC', '{}'::jsonb, now(), 'dispatching');

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-0000000000b4', NULL, true, NULL);
  ASSERT v_result ->> 'status' = 'claimed',
    'O12 an immediate review whose dispatch is running is claimed: ' || v_result::text;

  -- A review that was already published is not dispatchable again: the
  -- provider id is the record of the publication.
  INSERT INTO public.tiktok_review_drafts
    (id, user_id, social_account_id, revision, state, caption, media_file_id)
  VALUES
    ('d6000000-0000-4000-8000-000000000007', u_tt, acct_one, 1, 'pending_review',
     'a published review', 'd5000000-0000-4000-8000-000000000003');

  INSERT INTO public.posts
    (id, user_id, caption, platforms, media_file_ids, status, source, metadata)
  VALUES
    ('d3000000-0000-4000-8000-0000000000b5', u_tt, 'a published review', ARRAY['tiktok'],
     ARRAY['d5000000-0000-4000-8000-000000000003']::uuid[], 'pending', 'tiktok_review',
     jsonb_build_object('selected_account_ids', jsonb_build_array(acct_one)));

  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode,
     scheduled_at, time_zone, snapshot, consented_at, dispatch_state, provider_publish_id)
  VALUES
    ('d7000000-0000-4000-8000-000000000005', 'd6000000-0000-4000-8000-000000000007', u_tt,
     acct_one, 1, 'd8000000-0000-4000-8000-000000000007',
     'd3000000-0000-4000-8000-0000000000b5', 'now', NULL, 'UTC', '{}'::jsonb, now(),
     'dispatching', 'post-quota-published-fixture');

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-0000000000b5', NULL, true, NULL);
  ASSERT v_result ->> 'status' = 'refused',
    'O13 a review that was already published is refused';
  ASSERT v_result ->> 'reason' = 'review_not_dispatchable',
    'O13b the refusal of a published review names the dispatch';

  -- -----------------------------------------------------------------------
  -- A row that is being published is gone from the claimable rows
  -- -----------------------------------------------------------------------
  -- The strict claim is the one here: the row carries a request, and the
  -- caller expects it. The answer is still 'not_claimable' and not
  -- 'request_mismatch': the row is not claimable at all.
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at)
  VALUES ('d3000000-0000-4000-8000-0000000000b3', u_tt, ARRAY['tiktok'], 'processing',
          now() - interval '1 hour');

  SELECT publish_requested_at INTO v_expected
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-0000000000b3';

  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-0000000000b3', NULL, false, v_expected);
  ASSERT v_result ->> 'status' = 'refused',
    'O14 a row that is being published is refused';
  ASSERT v_result ->> 'reason' = 'not_claimable',
    'O14b the refusal of a row that is being published is not a mismatch';

  -- -----------------------------------------------------------------------
  -- Every refusal is written down (AGENTS.md rule 4)
  --
  -- A refusal that returns without a log row is an afternoon of blind
  -- debugging: the answer says what was refused and never why. The five
  -- refusals of the claim, the refusals of the retry and the refusals of the
  -- action claim each leave a row in public.system_logs that names the post
  -- and the reason.
  -- -----------------------------------------------------------------------
  -- The post that is not there.
  v_result := public.claim_post_processing(
                'd3000000-0000-4000-8000-0000000000f1', NULL, false, NULL);
  ASSERT v_result ->> 'status' = 'refused',
    'O15 a claim of a post that is not there is refused';
  ASSERT v_result ->> 'reason' = 'not_found',
    'O15b the refusal of a missing post names the missing post';
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.category = 'post'
                    AND l.level = 'warn'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f1'
                    AND l.metadata ->> 'reason' = 'not_found'
                    AND l.metadata ->> 'detail' = 'post_not_found'),
    'O15c the refusal of a missing post is written down';

  -- The review that does not match its consent (the refusals of O5 to O8).
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-000000000060'
                    AND l.metadata ->> 'reason' = 'review_consent_mismatch'
                    AND l.metadata ->> 'detail' = 'scheduled_mismatch'),
    'O16 the refusal of a review that does not match its consent is written down';

  -- The review that was already published (the refusal of O13).
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000b5'
                    AND l.metadata ->> 'reason' = 'review_not_dispatchable'
                    AND l.metadata ->> 'detail' = 'already_published'),
    'O17 the refusal of a published review is written down';

  -- The strict claim of a row that carries a request (the refusal of O3).
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-000000000051'
                    AND l.metadata ->> 'reason' = 'request_mismatch'),
    'O18 the refusal of a request mismatch is written down';

  -- The row that is being published (the refusal of O14).
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000b3'
                    AND l.metadata ->> 'reason' = 'not_claimable'
                    AND l.metadata ->> 'detail' = 'non_open_status'),
    'O19 the refusal of a row that is being published is written down';

  -- The admission of the retry.
  v_result := public.post_admit_retry_targets(
                'd3000000-0000-4000-8000-0000000000f2', u_tt, ARRAY[acct_one]);
  ASSERT v_result ->> 'status' = 'refused',
    'O19a the admission of a post that is not there is refused';
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'post_admit_retry_targets'
                    AND l.category = 'post'
                    AND l.level = 'warn'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f2'
                    AND l.metadata ->> 'reason' = 'not_found'),
    'O19b the refusal of the admission is written down';

  -- The retry of a row that has not settled.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000f3', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_fresh)));

  v_result := public.request_post_retry(
                'd3000000-0000-4000-8000-0000000000f3', u_tt, ARRAY[acct_fresh]);
  ASSERT v_result ->> 'reason' = 'not_retryable',
    'O19c the retry of a row that has not settled is refused';
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'request_post_retry'
                    AND l.category = 'post'
                    AND l.level = 'warn'
                    AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f3'
                    AND l.metadata ->> 'reason' = 'not_retryable'),
    'O19d the refusal of the retry is written down';

  -- The claim of an action lease without its arguments.
  v_result := public.claim_post_action_processing(NULL, u_tt, NULL, ARRAY[acct_fresh]);
  ASSERT v_result ->> 'reason' = 'missing_argument',
    'O19e the claim of an action lease without its arguments is refused';
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_action_processing'
                    AND l.category = 'post'
                    AND l.level = 'warn'
                    AND l.metadata ->> 'reason' = 'missing_argument'),
    'O19f the refusal of the action claim is written down';

  -- -----------------------------------------------------------------------
  -- The refusals the two callers pass through are written down ONCE.
  --
  -- The admission writes the row and the caller passes the answer through, so
  -- a second row would report the same refusal twice.
  -- -----------------------------------------------------------------------
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":2}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000f4', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_fresh_two)));
  UPDATE public.posts SET status = 'failed'
   WHERE id = 'd3000000-0000-4000-8000-0000000000f4';

  v_result := public.request_post_retry(
                'd3000000-0000-4000-8000-0000000000f4', u_tt, ARRAY[acct_one]);
  ASSERT v_result ->> 'reason' = 'tiktok_daily_cap',
    'O19g the retry onto a full account is refused';
  ASSERT (SELECT count(*) FROM public.system_logs l
           WHERE l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f4'
             AND l.metadata ->> 'reason' = 'tiktok_daily_cap') = 1,
    'O19h the refusal of the admission is written down once, and not twice';
  ASSERT (SELECT l.source FROM public.system_logs l
           WHERE l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f4'
             AND l.metadata ->> 'reason' = 'tiktok_daily_cap'
           LIMIT 1) = 'post_admit_retry_targets',
    'O19i the row of the refusal is the row of the admission';

  INSERT INTO public.posts (id, user_id, platforms, status, metadata)
  VALUES ('d3000000-0000-4000-8000-0000000000f5', u_tt, ARRAY['tiktok'], 'pending',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_fresh)));
  UPDATE public.posts
     SET status = 'failed',
         action_claim_id = 'da000000-0000-4000-8000-0000000000f1',
         action_claimed_at = now()
   WHERE id = 'd3000000-0000-4000-8000-0000000000f5';

  v_result := public.claim_post_action_processing(
                'd3000000-0000-4000-8000-0000000000f5', u_tt,
                'da000000-0000-4000-8000-0000000000f1', ARRAY[acct_one]);
  ASSERT v_result ->> 'reason' = 'tiktok_daily_cap',
    'O19j the claim of an action lease onto a full account is refused';
  ASSERT (SELECT count(*) FROM public.system_logs l
           WHERE l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f5'
             AND l.metadata ->> 'reason' = 'tiktok_daily_cap') = 1,
    'O19k the refusal of the action claim is written down once, and not twice';

  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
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

  -- An unclassified scheduled post with a TikTok selection and no result rows
  -- yet: claiming it directly into processing must classify its open state so
  -- both its reservation day and its TikTok targets survive.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, created_at, metadata)
  VALUES ('d3000000-0000-4000-8000-000000000093', u_c, ARRAY['tiktok'], 'scheduled',
          now() + interval '1 day', now() - interval '3 days',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_own)));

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
  ASSERT (SELECT count(*) FROM public.system_logs
            WHERE source = 'post_repair_reservation'
              AND category = 'post'
              AND level = 'warn'
              AND metadata ->> 'post_id' = 'd3000000-0000-4000-8000-000000000090'
              AND metadata ->> 'reason' = 'non_open_status') = 1,
    'P6b skipping a repair on a processing row writes a system_logs row';

  SELECT reservation_at INTO v_before
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000092';
  PERFORM public.post_repair_reservation('d3000000-0000-4000-8000-000000000092');
  ASSERT (SELECT reservation_at = v_before FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000092'),
    'P7 a queued retry keeps the day it was reserved for';
  ASSERT (SELECT count(*) FROM public.system_logs
            WHERE source = 'post_repair_reservation'
              AND category = 'post'
              AND level = 'warn'
              AND metadata ->> 'post_id' = 'd3000000-0000-4000-8000-000000000092'
              AND metadata ->> 'reason' = 'queued_retry') = 1,
    'P7b skipping a repair on a queued retry writes a system_logs row';

  PERFORM public.post_repair_reservation('d3000000-0000-4000-8000-000000000091');
  ASSERT (SELECT reservation_at = created_at FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000091'),
    'P8 an unscheduled review row keeps its creation day';
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_own]::uuid[]
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000091'),
    'P9 a repaired open row reserves the accounts it targets';

  ASSERT public.post_repair_reservation('d3000000-0000-4000-8000-0000000000ff') IS NULL,
    'P10 repairing a missing post returns NULL';
  ASSERT (SELECT count(*) FROM public.system_logs
            WHERE source = 'post_repair_reservation'
              AND category = 'post'
              AND level = 'warn'
              AND metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000ff'
              AND metadata ->> 'reason' = 'not_found') = 1,
    'P10b repairing a missing post writes a system_logs row';

  UPDATE public.posts SET status = 'processing'
   WHERE id = 'd3000000-0000-4000-8000-000000000093';
  ASSERT (SELECT reservation_at = scheduled_at FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000093'),
    'P11 claiming an unclassified scheduled post into processing keeps its scheduled reservation';
  ASSERT (SELECT tiktok_reserved_account_ids = ARRAY[acct_own]::uuid[]
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000093'),
    'P11b claiming an unclassified scheduled post into processing recovers its TikTok targets';
END
$legacy$;

-- ===========================================================================
-- Q. The publish request and the partner outbox
-- ===========================================================================
DO $request$
DECLARE
  u_lim uuid := 'd1000000-0000-4000-8000-000000000005';
  v_result jsonb;
  v_before_posts integer;
  v_before_bindings integer;
  v_before_deliveries integer;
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

  ASSERT public.request_immediate_publish('d3000000-0000-4000-8000-0000000000ff', u_lim) IS NULL,
    'Q3b an immediate publish request on a missing post returns NULL';
  ASSERT (SELECT count(*) FROM public.system_logs
            WHERE source = 'request_immediate_publish'
              AND category = 'post'
              AND level = 'warn'
              AND metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000ff'
              AND metadata ->> 'reason' = 'not_found') = 1,
    'Q3c an immediate publish refusal writes a system_logs row';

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

  -- The create restores the mode of the binding key: the key is deferrable
  -- only for the length of the call, so an orphan binding is refused right
  -- after the call and not at the end of the transaction.
  BEGIN
    INSERT INTO public.partner_api_posts (post_id, workspace_id)
    VALUES ('d3000000-0000-4000-8000-0000000000c1',
            'd4000000-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'Q4b an orphan partner binding was accepted';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  -- -----------------------------------------------------------------------
  -- The partner create on a full day
  -- -----------------------------------------------------------------------
  -- The day of the user is full, so the partner create is refused, and the
  -- refusal writes nothing: no post, no binding and no outbox row. The
  -- binding is written before the post, so it is the row that proves the
  -- whole call was rolled back.
  INSERT INTO public.workspaces (id, name, owner_id)
  VALUES ('d4000000-0000-4000-8000-000000000003', 'post-quota-full-workspace', u_lim);
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active, workspace_id)
  VALUES ('d4000000-0000-4000-8000-000000000004', u_lim, 'instagram', 'partner-ig-full',
          'partner_full', 'fixture-token', true, 'd4000000-0000-4000-8000-000000000003');

  -- The workspace needs a key and a webhook of its own, or the outbox probe
  -- below is vacuous: with no webhook that subscribes to the event, even a
  -- create that DID succeed would write no delivery row, so the probe could
  -- not tell a refused create from a workspace nobody listens to.
  INSERT INTO public.partner_api_keys
    (id, workspace_id, social_account_id, name, key_prefix, key_hash, scopes)
  VALUES
    ('d9000000-0000-4000-8000-000000000002', 'd4000000-0000-4000-8000-000000000003',
     'd4000000-0000-4000-8000-000000000004', 'post-quota-full-key', 'pk_test_quota_full',
     'post-quota-full-key-hash-fixture',
     ARRAY['posts:write', 'posts:schedule', 'webhooks:manage']);
  INSERT INTO public.partner_webhooks
    (id, workspace_id, created_by_key_id, url, events, secret, secret_version)
  VALUES
    ('da000000-0000-4000-8000-000000000002', 'd4000000-0000-4000-8000-000000000003',
     'd9000000-0000-4000-8000-000000000002', 'https://hooks.example.invalid/post-quota-full',
     ARRAY['post.scheduled'], 'post-quota-full-secret-fixture', 1);

  ASSERT (SELECT count(*) FROM public.partner_webhooks
            WHERE workspace_id = 'd4000000-0000-4000-8000-000000000003'
              AND is_active
              AND 'post.scheduled' = ANY (events)) = 1,
    'Q10a the workspace of the refused create subscribes to the schedule event';

  SELECT count(*) INTO v_before_posts FROM public.posts WHERE caption = 'a partner post of a full day';
  SELECT count(*) INTO v_before_bindings FROM public.partner_api_posts
   WHERE workspace_id = 'd4000000-0000-4000-8000-000000000003';
  SELECT count(*) INTO v_before_deliveries FROM public.partner_webhook_deliveries;

  BEGIN
    PERFORM public.partner_create_post(
                  'd4000000-0000-4000-8000-000000000003', NULL,
                  u_lim,
                  'a partner post of a full day', ARRAY['instagram'], ARRAY[]::uuid[],
                  ARRAY['d4000000-0000-4000-8000-000000000004']::uuid[],
                  (((now() AT TIME ZONE 'Asia/Kuwait')::date + 1)::text || ' 12:00:00+03')::timestamptz);
    RAISE EXCEPTION 'Q7 a partner create onto a full day was accepted';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM LIKE 'POST_QUOTA_DAILY_EXCEEDED%',
      'Q7 a partner create onto a full day is refused';
  END;

  ASSERT (SELECT count(*) FROM public.posts WHERE caption = 'a partner post of a full day') = v_before_posts,
    'Q8 a refused partner create writes no post';
  ASSERT (SELECT count(*) FROM public.partner_api_posts
            WHERE workspace_id = 'd4000000-0000-4000-8000-000000000003') = v_before_bindings,
    'Q9 a refused partner create writes no binding';
  ASSERT (SELECT count(*) FROM public.partner_webhook_deliveries) = v_before_deliveries,
    'Q10 a refused partner create writes no outbox row';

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
-- L. The browser writes and the refusals (tests 18, 38, 39; Appendix A
--   r4805463405, r4805463416, r4805463447)
--
-- The role is the real one, and the guard is on.
-- ===========================================================================
-- The rows of the reservation pins are written with the guard OFF: a row
-- that is overdue cannot be written with the guard on, because the guard
-- refuses a move into the past.
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

-- A completed row: rule 1 keeps its reservation where it is.
INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
VALUES ('d3000000-0000-4000-8000-000000000026', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'scheduled', now() + interval '3 days');
UPDATE public.posts SET status = 'completed'
 WHERE id = 'd3000000-0000-4000-8000-000000000026';

-- An overdue scheduled row: rule 5 keeps its reservation where it is.
INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
VALUES ('d3000000-0000-4000-8000-000000000027', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'scheduled', now() + interval '3 days');
UPDATE public.posts SET scheduled_at = now() - interval '3 days'
 WHERE id = 'd3000000-0000-4000-8000-000000000027';

-- An unscheduled pending row: rule 8 keeps its reservation where it is.
INSERT INTO public.posts (id, user_id, platforms, status)
VALUES ('d3000000-0000-4000-8000-000000000028', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'pending');

-- A scheduled review row: the instant of its request belongs to the review
-- flow, so the browser may not name it.
INSERT INTO public.posts (id, user_id, platforms, status, source, scheduled_at)
VALUES ('d3000000-0000-4000-8000-000000000029', 'd1000000-0000-4000-8000-000000000002',
        ARRAY['facebook'], 'scheduled', 'tiktok_review', now() + interval '2 days');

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

SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SELECT set_config('request.jwt.claim.sub', '', true);
SET LOCAL ROLE anon;

DO $anonymous_posts$
DECLARE
  p_browser uuid := 'd3000000-0000-4000-8000-000000000009';
BEGIN
  ASSERT auth.uid() IS NULL, 'the anonymous browser has no subject';
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE id = p_browser),
    'the anonymous browser cannot read the known owner post';
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts),
    'the anonymous browser cannot list any posts';
END
$anonymous_posts$;

RESET ROLE;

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
  v_reservation timestamptz;
  v_rule_version smallint;
BEGIN
  ASSERT EXISTS (SELECT 1 FROM public.posts WHERE id = p_browser AND user_id = u_a),
    'the authenticated owner can read the same known post';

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

  -- The reservation of a row is the server's own: a browser may not name a
  -- day and may not name a rule version, so both keep the values of the row.
  -- The three rows are the three rules that would otherwise fill the day
  -- from the value the browser wrote: rule 1 of a settled row, rule 5 of an
  -- overdue row and rule 8 of an unscheduled row.
  SELECT reservation_at INTO v_reservation
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000026';
  UPDATE public.posts SET reservation_at = NULL
   WHERE id = 'd3000000-0000-4000-8000-000000000026';
  ASSERT (SELECT reservation_at = v_reservation
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000026'),
    'L23 a browser cannot clear the reservation of a settled row';

  SELECT reservation_at INTO v_reservation
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000027';
  UPDATE public.posts SET reservation_at = NULL
   WHERE id = 'd3000000-0000-4000-8000-000000000027';
  ASSERT (SELECT reservation_at = v_reservation
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000027'),
    'L24 a browser cannot clear the reservation of an overdue row';

  -- The reservation of an unscheduled row is the server's own as well: a
  -- browser may not name the day and may not name the rule version, so BOTH
  -- keep the values of the row. The one write clears both at once, so the
  -- assertions are about the pair and not about one column at a time.
  SELECT reservation_at, reservation_rule_version
    INTO v_reservation, v_rule_version
    FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000028';
  UPDATE public.posts SET reservation_at = NULL, reservation_rule_version = NULL
   WHERE id = 'd3000000-0000-4000-8000-000000000028';
  ASSERT (SELECT reservation_at = v_reservation
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000028'),
    'L25 a browser cannot clear the reservation of an unscheduled row';
  ASSERT (SELECT reservation_rule_version = v_rule_version
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000028'),
    'L25b a browser cannot clear the rule version of an unscheduled row';

  -- The request of a review row belongs to the review flow: the browser may
  -- neither move it nor name it on a row it creates.
  BEGIN
    UPDATE public.posts SET publish_requested_at = now()
     WHERE id = 'd3000000-0000-4000-8000-000000000029';
    RAISE EXCEPTION 'L26 a browser wrote the request of a review row';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%',
      'L26 the refusal of a browser request carries its prefix';
  END;

  -- The same write with the guard OFF. The refusals of §4.4 b are the refusals
  -- of the guard, and the guard is the switch of §4.10, so an UPDATE matches
  -- an INSERT: with the guard off the write is accepted.
  --
  -- The review lock of the TikTok lifecycle (20261003120000) does not refuse
  -- it either: it guards the source, the submission, the time, the caption,
  -- the platforms, the media and the selection, and the request of the row is
  -- not one of them. So the write goes through and the row carries a request.
  --
  -- The setting is written as the owner: the browser may not write the
  -- settings of the rollout (the policy of app_settings refuses the write of
  -- a client), and a refused write is a silent no-op, which would leave the
  -- guard on and make this test prove nothing.
  RESET ROLE;
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';
  SET LOCAL ROLE authenticated;

  UPDATE public.posts SET publish_requested_at = now()
   WHERE id = 'd3000000-0000-4000-8000-000000000029';

  ASSERT (SELECT publish_requested_at IS NOT NULL
            FROM public.posts WHERE id = 'd3000000-0000-4000-8000-000000000029'),
    'L26b with the guard off the browser may name the request of a review row';

  RESET ROLE;
  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  SET LOCAL ROLE authenticated;

  BEGIN
    INSERT INTO public.posts (user_id, platforms, status, source, publish_requested_at)
    VALUES (u_a, ARRAY['tiktok'], 'pending', 'tiktok_review', now());
    RAISE EXCEPTION 'L27 a browser created a review row with a request';
  EXCEPTION WHEN insufficient_privilege THEN
    ASSERT SQLERRM LIKE 'POST_TRANSITION_NOT_ALLOWED%',
      'L27 the refusal of a forged review request carries its prefix';
  END;
END
$browser$;

RESET ROLE;

-- ---------------------------------------------------------------------------
-- R. PR 1.1: the catalog, the neutral edits and the non-strict claim (#731).
--
-- The races of this work are in post_quota_reservation_races.sql. This block
-- proves the three things a race cannot:
--
--   * the catalog: the two counters are VOLATILE, the midnight helper is not,
--     and the five functions kept their owner, their security, their search
--     path and their effective privileges;
--   * the statements that must never touch the quota row: a caption edit, a
--     pure release, an original retry and a backfill row. They must neither
--     LOCK the row nor WRITE it;
--   * the claim: with the guard off, a caller that passed NO expectation still
--     claims an open row, and a caller that passed a stale expectation is
--     refused in SQL, with the row untouched and the refusal written down;
--   * the privileged reassignment: a transfer into a full day of the
--     destination is refused in SQL with the typed daily error, and the row
--     keeps its owner (GR-002) — from a pending source AND from a failed
--     source, whose old row must never exempt the destination's addition
--     (r4990159855);
--   * a quota row that cannot be locked: three misses refuse BOTH functions
--     with the typed PT409 (PostgREST 12.2.11 retries 40001) and leave nothing behind, and the proof is reset
--     for every user of a multi-owner statement (GR2-001).
-- ---------------------------------------------------------------------------
DO $pr11$
DECLARE
  u_r     uuid := 'd1000000-0000-4000-8000-00000000000f';
  u_rx    uuid;
  acct_r  uuid := 'd2000000-0000-4000-8000-000000000013';
  p_cap   uuid := 'd9000000-0000-4000-8000-000000000003';
  p_rel   uuid := 'd9000000-0000-4000-8000-000000000004';
  p_retry uuid := 'd9000000-0000-4000-8000-000000000005';
  p_back  uuid := 'd9000000-0000-4000-8000-000000000006';
  p_new   uuid := 'd9000000-0000-4000-8000-000000000007';
  p_claim uuid := 'd9000000-0000-4000-8000-000000000008';
  p_full  uuid;
  p_move  uuid;
  u_nl       uuid;
  acct_nl    uuid;
  p_nl_admit uuid;
  p_nl_retry uuid;
  v_result jsonb;
  v_expected timestamptz;
  v_stamp timestamptz;
  v_sqlstate text;
  v_message text;
BEGIN
  -- -------------------------------------------------------------------------
  -- The catalog.
  -- -------------------------------------------------------------------------
  ASSERT (SELECT provolatile = 'v'
            FROM pg_proc
           WHERE oid = 'public.post_quota_usage(uuid,date,text,uuid)'::regprocedure),
    'R1 the plan counter is VOLATILE, so a waiter counts with a fresh snapshot';

  ASSERT (SELECT provolatile = 'v'
            FROM pg_proc
           WHERE oid = 'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)'::regprocedure),
    'R2 the TikTok counter is VOLATILE for the same reason (NF-001)';

  ASSERT (SELECT provolatile = 's'
            FROM pg_proc
           WHERE oid = 'public.post_quota_next_local_midnight(text,date)'::regprocedure),
    'R3 the midnight helper keeps its volatility: it reads no table and no row';

  -- The five functions kept their owner, their SECURITY DEFINER and their
  -- pinned search path. CREATE OR REPLACE does not reset any of them, and
  -- this PR must not have.
  ASSERT (SELECT count(*) = 5
            FROM pg_proc p
           WHERE p.oid IN ('public.post_quota_usage(uuid,date,text,uuid)'::regprocedure,
                           'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)'::regprocedure,
                           'public.posts_admit_reservations()'::regprocedure,
                           'public.post_admit_retry_targets(uuid,uuid,uuid[])'::regprocedure,
                           'public.claim_post_processing(uuid,timestamptz,boolean,timestamptz)'::regprocedure)
             AND p.prosecdef
             AND p.proconfig = ARRAY['search_path=public, pg_temp']
             AND pg_get_userbyid(p.proowner) = 'supabase_admin'),
    'R4 the five functions kept their owner, their definer security and their pinned search path';

  -- The effective privileges are the ones PR 1 left: the server may call all
  -- five, the two internal helpers included, and no browser role gained
  -- anything.
  ASSERT has_function_privilege('service_role', 'public.post_quota_usage(uuid,date,text,uuid)', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.posts_admit_reservations()', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.post_admit_retry_targets(uuid,uuid,uuid[])', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.claim_post_processing(uuid,timestamptz,boolean,timestamptz)', 'EXECUTE'),
    'R5 service_role keeps EXECUTE on the five functions, the internal helpers included';

  ASSERT NOT has_function_privilege('anon', 'public.post_quota_usage(uuid,date,text,uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.post_quota_usage(uuid,date,text,uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.post_tiktok_daily_usage(uuid,uuid,date,uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.posts_admit_reservations()', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.posts_admit_reservations()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.post_admit_retry_targets(uuid,uuid,uuid[])', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.post_admit_retry_targets(uuid,uuid,uuid[])', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.claim_post_processing(uuid,timestamptz,boolean,timestamptz)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.claim_post_processing(uuid,timestamptz,boolean,timestamptz)', 'EXECUTE'),
    'R6 no browser role may execute any of the five functions';

  -- -------------------------------------------------------------------------
  -- The fixtures of the neutral edits.
  -- -------------------------------------------------------------------------
  INSERT INTO auth.users (id, email)
  VALUES (u_r, 'post-quota-pr11@example.invalid');

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (acct_r, u_r, 'tiktok', 'tt-pr11', 'pr11_one', 'fixture-token', true);

  UPDATE public.app_settings SET value = '{"mode":"reservation","public_guard":true}'::jsonb
   WHERE key = 'post_quota_rollout';
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_cap, u_r, ARRAY['facebook'], 'scheduled', now() + interval '2 days');

  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_rel, u_r, ARRAY['facebook'], 'scheduled', now() + interval '3 days');

  -- The retry fixture: a failed TikTok post that reserves the account, so the
  -- account IS an original destination of its retry.
  INSERT INTO public.posts (id, user_id, platforms, status, metadata, scheduled_at)
  VALUES (p_retry, u_r, ARRAY['tiktok'], 'failed',
          jsonb_build_object('selected_account_ids', jsonb_build_array(acct_r)),
          now() + interval '1 day');

  -- The backfill fixture: a row the backfill has not reached yet. It is
  -- written with the triggers off, exactly as the deployment step leaves such
  -- a row, so its rule version is still NULL.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.posts (id, user_id, platforms, status, created_at, scheduled_at)
  VALUES (p_back, u_r, ARRAY['facebook'], 'scheduled', now(), now() + interval '4 days');
  SET LOCAL session_replication_role = origin;

  -- The row whose retry adds a NEW destination.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_new, u_r, ARRAY['facebook'], 'failed', now() + interval '1 day');

  -- The quota row is recreated NOW, after every fixture post exists, so the
  -- assertions below are about the edit and not about a row that was never
  -- written.
  DELETE FROM public.user_quotas WHERE user_id = u_r;
  INSERT INTO public.user_quotas (user_id, updated_at, max_posts_per_day, max_posts_per_month)
  VALUES (u_r, '2000-01-01 00:00:00+00', -1, -1);

  -- -------------------------------------------------------------------------
  -- The statements that must not touch the quota row.
  -- -------------------------------------------------------------------------
  UPDATE public.posts SET caption = 'an edited caption' WHERE id = p_cap;
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R7 a caption edit does not write the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_r),
    'R8 a caption edit does not lock the quota row';

  -- A pure release: the row stops counting, so no bucket grows.
  UPDATE public.posts SET status = 'failed' WHERE id = p_rel;
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R9 a pure release does not write the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_r),
    'R10 a pure release does not lock the quota row';

  -- An original destination of a retry: exempt, so nothing is locked.
  v_result := public.post_admit_retry_targets(p_retry, u_r, ARRAY[acct_r]);
  ASSERT v_result ->> 'status' = 'accepted',
    'R11 a retry onto an original destination is accepted: ' || v_result::text;
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R12 a retry onto an original destination does not write the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_r),
    'R13 a retry onto an original destination does not lock the quota row';

  -- A backfill row: the BEFORE side never counted, so the exemption puts it
  -- back on the bucket it now occupies and nothing grows.
  UPDATE public.posts SET caption = 'a caption of an unclassified row' WHERE id = p_back;
  ASSERT (SELECT reservation_rule_version IS NOT NULL FROM public.posts WHERE id = p_back),
    'R14 the write classified the backfill row';
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R15 the write of a backfill row does not write the quota row';
  ASSERT (SELECT xmax::text = '0' FROM public.user_quotas WHERE user_id = u_r),
    'R16 the write of a backfill row does not lock the quota row';

  -- -------------------------------------------------------------------------
  -- A lock is not a write.
  --
  -- In reservation mode a retry that adds a NEW destination locks the quota
  -- row, whatever the cap says. With the cap OFF the retry is accepted and
  -- the row is NOT written: acquiring a row lock and bumping updated_at are
  -- two different things.
  -- -------------------------------------------------------------------------
  UPDATE public.app_settings SET value = '{"enabled":false,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  v_result := public.post_admit_retry_targets(p_new, u_r, ARRAY[acct_r]);
  ASSERT v_result ->> 'status' = 'accepted',
    'R17 a retry onto a new destination is accepted while the cap is off: ' || v_result::text;
  ASSERT (SELECT xmax::text <> '0' FROM public.user_quotas WHERE user_id = u_r),
    'R18 the retry locked the quota row';
  ASSERT (SELECT updated_at = '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R19 the retry did not write the quota row, because no check was enforced';

  -- The control: the SAME retry with the cap ON writes the row.
  UPDATE public.app_settings SET value = '{"enabled":true,"limit":10}'::jsonb
   WHERE key = 'tiktok_daily_post_cap';

  v_result := public.post_admit_retry_targets(p_new, u_r, ARRAY[acct_r]);
  ASSERT v_result ->> 'status' = 'accepted',
    'R20 the same retry is accepted with the cap on: ' || v_result::text;
  ASSERT (SELECT updated_at <> '2000-01-01 00:00:00+00'::timestamptz
            FROM public.user_quotas WHERE user_id = u_r),
    'R21 the enforced retry wrote the quota row';

  -- -------------------------------------------------------------------------
  -- A privileged reassignment must pay for the bucket it fills (GR-002).
  --
  -- The prefilter proves a bucket can grow only when the BEFORE side belongs
  -- to the SAME owner as the AFTER side. A privileged UPDATE that moves a
  -- row to another user is a real addition for the destination: the
  -- destination must take the lock and be checked, and a destination whose
  -- day is full refuses the transfer in SQL. A prefilter that matched the
  -- old row by the post id alone skipped the destination's lock and admitted
  -- the transfer into a full day.
  --
  -- The reassignment is a privileged write ON PURPOSE: the browser is
  -- refused by the ownership guard of section 4.4 b (L11), so the quota
  -- behaviour below is reachable only through the service role.
  -- -------------------------------------------------------------------------
  u_rx := 'd1000000-0000-4000-8000-000000000010';
  p_full := 'd9000000-0000-4000-8000-00000000000b';
  p_move := 'd9000000-0000-4000-8000-00000000000c';

  INSERT INTO auth.users (id, email)
  VALUES (u_rx, 'post-quota-pr11-reassign@example.invalid');

  -- The destination of the transfer: ONE post a day.
  INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
  VALUES (u_rx, 1, -1, -1)
  ON CONFLICT (user_id) DO UPDATE SET
    max_posts_per_day = EXCLUDED.max_posts_per_day,
    max_posts_per_month = EXCLUDED.max_posts_per_month,
    max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

  -- The destination's day is full.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_full, u_rx, ARRAY['facebook'], 'pending', now());

  -- The row the transfer moves: it belongs to the unlimited source, and it
  -- carries a reservation of the SAME day.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_move, u_r, ARRAY['facebook'], 'pending', now());

  BEGIN
    UPDATE public.posts SET user_id = u_rx WHERE id = p_move;
    RAISE EXCEPTION 'R38 a reassignment into a full day was accepted';
  EXCEPTION
    WHEN check_violation THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE,
                              v_message  = MESSAGE_TEXT;
      ASSERT v_sqlstate = '23514',
        'R39 the reassignment refusal carries SQLSTATE 23514, and not ' || v_sqlstate;
      ASSERT v_message LIKE 'POST_QUOTA_DAILY_EXCEEDED%',
        'R40 the reassignment refusal names the daily quota: ' || v_message;
  END;

  ASSERT (SELECT user_id = u_r FROM public.posts WHERE id = p_move),
    'R41 the refused reassignment preserved the owner of the row';
  ASSERT (SELECT user_id = u_rx FROM public.posts WHERE id = p_full),
    'R42 the destination kept the row that filled its day';

  -- -------------------------------------------------------------------------
  -- The SAME reassignment, from a FAILED post (r4990159855).
  --
  -- The delta exemptions used to match the BEFORE row by the post id alone,
  -- so a failed row moved to ANOTHER user exempted the DESTINATION's
  -- addition: the exemption treated the row as re-occupying a bucket it
  -- never counted for the destination, the net delta came out zero, the
  -- check was skipped, and the transfer was admitted into the full day
  -- (reproduced 2/1). The o2 recordsets now carry user_id and match the
  -- BEFORE row BY OWNER TOO, so this transfer is refused exactly like the
  -- pending one above, while a same-owner failed -> pending re-occupancy
  -- stays exempt (the L and N blocks prove those).
  -- -------------------------------------------------------------------------
  p_move := 'd9000000-0000-4000-8000-000000000011';

  -- The failed source row. It must fail AFTER it held its reservation, the
  -- way a real failed post does: the compute trigger freezes the
  -- reservation of a row that turns failed (§4.3 decision 6), so the row
  -- re-occupies its stored day when it is reactivated. A failed-from-birth
  -- row would carry no reservation at all and would transfer as a parked
  -- row that counts nowhere -- accepted, correctly, and proving nothing.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES (p_move, u_r, ARRAY['facebook'], 'pending', now());
  UPDATE public.posts SET status = 'failed' WHERE id = p_move;
  ASSERT (SELECT reservation_at IS NOT NULL FROM public.posts WHERE id = p_move),
    'R57pre the failed source row kept the frozen reservation of its former day';

  BEGIN
    UPDATE public.posts SET user_id = u_rx, status = 'pending' WHERE id = p_move;
    RAISE EXCEPTION 'R57 a failed-post reassignment into a full day was accepted';
  EXCEPTION
    WHEN check_violation THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE,
                              v_message  = MESSAGE_TEXT;
      ASSERT v_sqlstate = '23514',
        'R58 the failed-post transfer refusal carries SQLSTATE 23514, and not ' || v_sqlstate;
      ASSERT v_message LIKE 'POST_QUOTA_DAILY_EXCEEDED%',
        'R59 the failed-post transfer refusal names the daily quota: ' || v_message;
  END;

  ASSERT (SELECT user_id = u_r AND status = 'failed' FROM public.posts WHERE id = p_move),
    'R60 the refused failed-post transfer preserved the owner and the failed status of the row';
  ASSERT (SELECT count(*) = 1 FROM public.posts
           WHERE user_id = u_rx AND status = 'pending'
             AND scheduled_at >= date_trunc('day', now())
             AND scheduled_at < date_trunc('day', now()) + interval '1 day'),
    'R61 the destination still holds only the row that filled its day';

  -- -------------------------------------------------------------------------
  -- A quota row that cannot be locked fails closed (GR2-001).
  --
  -- Before the round 2 fix the lock loop proved the lock with FOUND, and a
  -- FOR loop that exhausts its three attempts ends with FOUND TRUE: true for
  -- having iterated, not for a row held. Three misses therefore passed the
  -- check, and BOTH functions admitted on an unlocked read (reproduced: a
  -- post insert and a retry both accepted with zero quota rows in the
  -- database). The fix captures the PERFORM's result in v_locked, a flag
  -- reset for every user and every loop, and refuses with the typed PT409
  -- (PostgREST 12.2.11 retries 40001).
  --
  -- The miss is simulated WITHOUT concurrency, deterministically: a fixture
  -- trigger of THIS transaction cancels the quota-row INSERT of one absent
  -- user, so no row ever materialises and every attempt of every loop
  -- misses. The trigger is scoped to the fixture's user id alone, and the
  -- ROLLBACK of the suite removes it with everything else, so nothing
  -- leaks into the database or into any other statement.
  -- -------------------------------------------------------------------------
  u_nl := 'd1000000-0000-4000-8000-000000000011';
  acct_nl := 'd2000000-0000-4000-8000-000000000014';
  p_nl_admit := 'd9000000-0000-4000-8000-00000000000d';
  p_nl_retry := 'd9000000-0000-4000-8000-00000000000e';

  INSERT INTO auth.users (id, email)
  VALUES (u_nl, 'post-quota-pr11-nolock@example.invalid');

  -- The signup trigger of auth.users creates a quota row of its own. The
  -- scenario needs an ABSENT row, so it is deleted before the suppressor is
  -- armed: from then on no path can materialise the row again.
  DELETE FROM public.user_quotas WHERE user_id = u_nl;

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (acct_nl, u_nl, 'tiktok', 'tt-pr11b', 'pr11_two', 'fixture-token', true);

  -- The user has NO quota row, so the INSERT of the lock loop is the path a
  -- concurrent creator of the row loses. The trigger makes it lose forever.
  EXECUTE 'CREATE FUNCTION pg_temp.pr11_miss_quota_row() RETURNS trigger LANGUAGE plpgsql AS $t$ BEGIN RETURN NULL; END $t$';
  EXECUTE 'CREATE TRIGGER pr11_miss_quota_row BEFORE INSERT ON public.user_quotas FOR EACH ROW WHEN (new.user_id = ' ||
          quote_literal(u_nl::text) || '::uuid) EXECUTE FUNCTION pg_temp.pr11_miss_quota_row()';

  -- 1. The ADMISSION of a post: three misses must refuse, never admit.
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
    VALUES (p_nl_admit, u_nl, ARRAY['facebook'], 'pending', now());
    RAISE EXCEPTION 'R43 an un-lockable quota row admitted a post';
  EXCEPTION
    WHEN SQLSTATE 'PT409' THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE,
                              v_message  = MESSAGE_TEXT;
      ASSERT v_sqlstate = 'PT409',
        'R44 the admission refusal carries SQLSTATE PT409, and not ' || v_sqlstate;
      ASSERT starts_with(v_message, 'POST_QUOTA_LOCK_UNAVAILABLE'),
        'R45 the admission refusal names the unavailable lock: ' || v_message;
  END;

  ASSERT NOT EXISTS (SELECT 1 FROM public.posts WHERE id = p_nl_admit),
    'R46 the refused admission left no post behind';

  -- 2. The RETRY of a failed post: the same three misses, the same refusal,
  --    and no side effect of the retry at all.
  --    A failed post never counts, so its own insert above needs no lock.
  --    The post carries NO TikTok platform and NO reserved account, so the
  --    classification cannot freeze the retry's account as an ORIGINAL
  --    destination: the account of the retry is then a NEW candidate, and
  --    the candidate set is what forces the lock.
  INSERT INTO public.posts (id, user_id, platforms, status)
  VALUES (p_nl_retry, u_nl, ARRAY['facebook'], 'failed');

  BEGIN
    v_result := public.post_admit_retry_targets(p_nl_retry, u_nl, ARRAY[acct_nl]);
    RAISE EXCEPTION 'R47 an un-lockable quota row admitted a retry: %', v_result;
  EXCEPTION
    WHEN SQLSTATE 'PT409' THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE,
                              v_message  = MESSAGE_TEXT;
      ASSERT v_sqlstate = 'PT409',
        'R48 the retry refusal carries SQLSTATE PT409, and not ' || v_sqlstate;
      ASSERT starts_with(v_message, 'POST_QUOTA_LOCK_UNAVAILABLE'),
        'R49 the retry refusal names the unavailable lock: ' || v_message;
  END;

  ASSERT (SELECT count(*) = 0 FROM public.post_tiktok_retry_additions
           WHERE post_id = p_nl_retry),
    'R50 the refused retry recorded no addition';

  -- 3. The flag is reset for EVERY user. One multi-owner INSERT touches two
  --    owners: the first (unlimited) takes its lock and passes, the second
  --    is the un-lockable user. A proof carried over from the first user
  --    would let the second admit with no lock at all; the fix refuses the
  --    whole statement instead.
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
    SELECT x.id, x.owner, ARRAY['facebook'], 'pending', now()
      FROM (VALUES
              ('d9000000-0000-4000-8000-00000000000f'::uuid,
               'd1000000-0000-4000-8000-000000000002'::uuid),
              ('d9000000-0000-4000-8000-000000000010'::uuid,
               u_nl)) AS x(id, owner);
    RAISE EXCEPTION 'R51 an un-lockable second owner admitted a multi-owner insert';
  EXCEPTION
    WHEN SQLSTATE 'PT409' THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE,
                              v_message  = MESSAGE_TEXT;
      ASSERT v_sqlstate = 'PT409',
        'R52 the multi-owner refusal carries SQLSTATE PT409, and not ' || v_sqlstate;
      ASSERT starts_with(v_message, 'POST_QUOTA_LOCK_UNAVAILABLE'),
        'R53 the multi-owner refusal names the unavailable lock: ' || v_message;
  END;

  ASSERT NOT EXISTS (SELECT 1 FROM public.posts
                      WHERE id IN ('d9000000-0000-4000-8000-00000000000f',
                                   'd9000000-0000-4000-8000-000000000010')),
    'R54 the refused multi-owner insert left neither row behind';

  -- The suppressor is removed before the next section: nothing after this
  -- block may see a cancelled quota-row insert.
  EXECUTE 'DROP TRIGGER pr11_miss_quota_row ON public.user_quotas';
  EXECUTE 'DROP FUNCTION pg_temp.pr11_miss_quota_row()';

  -- The user the suppressor was scoped to was never written, by any path.
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_quotas WHERE user_id = u_nl),
    'R55 no path of this block materialised the quota row';
  ASSERT NOT EXISTS (SELECT 1 FROM public.posts
                      WHERE user_id = u_nl AND status IS DISTINCT FROM 'failed'),
    'R56 no path of this block admitted a post of the user';

  -- -------------------------------------------------------------------------
  -- The non-strict claim.
  --
  -- The guard is off, so the function is not the strict claim. A caller that
  -- holds NO expectation still claims an open row; a caller that holds a stale
  -- one is refused in SQL, the row is never moved to processing, and the
  -- refusal is written down.
  -- -------------------------------------------------------------------------
  UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
   WHERE key = 'post_quota_rollout';

  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, publish_requested_at)
  VALUES (p_claim, u_r, ARRAY['facebook'], 'scheduled', now() + interval '2 days', NULL);

  SELECT scheduled_at INTO v_expected FROM public.posts WHERE id = p_claim;

  -- The stale schedule: the row no longer carries the instant the caller
  -- selected.
  v_result := public.claim_post_processing(p_claim, v_expected - interval '1 day', false, NULL);
  ASSERT v_result ->> 'status' = 'refused',
    'R22 a stale schedule is refused with the guard off: ' || v_result::text;
  ASSERT v_result ->> 'reason' = 'not_claimable',
    'R23 the refusal names the claim condition';
  ASSERT (SELECT status = 'scheduled' AND processing_started_at IS NULL
            FROM public.posts WHERE id = p_claim),
    'R24 the refused claim left the row untouched';
  ASSERT EXISTS (SELECT 1 FROM public.system_logs l
                  WHERE l.source = 'claim_post_processing'
                    AND l.metadata ->> 'post_id' = p_claim::text
                    AND l.metadata ->> 'reason' = 'not_claimable'
                    AND l.metadata ->> 'detail' = 'claim_condition_unmet'),
    'R25 the refusal of a stale schedule is written down';

  -- The stale request stamp.
  v_result := public.claim_post_processing(p_claim, NULL, false, now());
  ASSERT v_result ->> 'status' = 'refused',
    'R26 a stale request stamp is refused with the guard off: ' || v_result::text;
  ASSERT (SELECT status = 'scheduled' AND processing_started_at IS NULL
            FROM public.posts WHERE id = p_claim),
    'R27 the refused claim of a stale request left the row untouched';

  -- The MIXED case: a stale request stamp together with a schedule that
  -- happens to match. The Edge helper gives the request stamp precedence, and
  -- so does the database.
  v_result := public.claim_post_processing(p_claim, v_expected, false, now());
  ASSERT v_result ->> 'status' = 'refused',
    'R28 a stale request stamp is refused even when the schedule matches: ' || v_result::text;
  ASSERT (SELECT status = 'scheduled' AND processing_started_at IS NULL
            FROM public.posts WHERE id = p_claim),
    'R29 the refused mixed claim left the row untouched';

  -- The explicit "unscheduled" expectation on a row that is not a review and
  -- that carries a schedule.
  v_result := public.claim_post_processing(p_claim, NULL, true, NULL);
  ASSERT v_result ->> 'status' = 'refused',
    'R30 an explicit unscheduled expectation is refused on a scheduled row: ' || v_result::text;
  ASSERT (SELECT status = 'scheduled' AND processing_started_at IS NULL
            FROM public.posts WHERE id = p_claim),
    'R31 the refused unscheduled claim left the row untouched';

  -- The positive control: the schedule the caller selected still holds.
  v_result := public.claim_post_processing(p_claim, v_expected, false, NULL);
  ASSERT v_result ->> 'status' = 'claimed',
    'R32 a matching schedule is still claimed: ' || v_result::text;
  ASSERT (SELECT status = 'processing' AND processing_started_at IS NOT NULL
            FROM public.posts WHERE id = p_claim),
    'R33 the claim moved the row to processing';

  -- The legacy caller that holds no expectation at all.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at)
  VALUES ('d9000000-0000-4000-8000-000000000009', u_r, ARRAY['facebook'], 'pending', NULL);

  v_result := public.claim_post_processing('d9000000-0000-4000-8000-000000000009', NULL, false, NULL);
  ASSERT v_result ->> 'status' = 'claimed',
    'R34 a caller with no expectation still claims an open row: ' || v_result::text;

  -- The request stamp of a row that carries one.
  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, publish_requested_at)
  VALUES ('d9000000-0000-4000-8000-00000000000a', u_r, ARRAY['facebook'], 'pending',
          now() + interval '2 days', now() - interval '1 hour');

  SELECT publish_requested_at INTO v_stamp
    FROM public.posts WHERE id = 'd9000000-0000-4000-8000-00000000000a';

  v_result := public.claim_post_processing(
                'd9000000-0000-4000-8000-00000000000a', NULL, false, v_stamp);
  ASSERT v_result ->> 'status' = 'claimed',
    'R35 a matching request stamp is still claimed: ' || v_result::text;

  -- The missing post: the settings are read AFTER this exit, so the answer is
  -- still not_found and exactly one refusal row is written.
  v_result := public.claim_post_processing('d3000000-0000-4000-8000-0000000000f9', NULL, false, NULL);
  ASSERT v_result ->> 'status' = 'refused' AND v_result ->> 'reason' = 'not_found',
    'R36 a missing post is still refused as not_found: ' || v_result::text;
  ASSERT (SELECT count(*) = 1 FROM public.system_logs l
           WHERE l.source = 'claim_post_processing'
             AND l.metadata ->> 'post_id' = 'd3000000-0000-4000-8000-0000000000f9'),
    'R37 the refusal of a missing post is written down exactly once';
END
$pr11$;

-- The mode goes back to the inert state before the transaction ends.
UPDATE public.app_settings SET value = '{"mode":"creation_date","public_guard":false}'::jsonb
 WHERE key = 'post_quota_rollout';

ROLLBACK;

\echo '=== post_quota_reservation: ALL CHECKS PASSED ==='
