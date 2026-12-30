-- supabase/tests/tiktok_publish_attempts.sql
-- TikTok durable publish attempts (migrations 20261216120000 and
-- 20261216130000). One transaction, synthetic fixtures, labelled ASSERTs,
-- expected refusals in nested BEGIN/EXCEPTION blocks, ROLLBACK, sentinel last.
-- Assumes both migrations are already applied. No secrets and no real accounts.
--
-- Covers the binding decisions of docs/superpowers/plans/
-- 2026-12-16-tiktok-false-failure-durable-publish-id.md §12:
--   D1  the attempt fence, the content/target binding, the idempotent replay
--       and the destinations that forbid a re-upload (R1-R11, M1-M9);
--   D2  the horizon stops polling and keeps the row pending (H1-H5), and the
--       saved-event work that stays reachable after the cutoff (E1-E6);
--   D3  the atomic review submission + attempt and the guarded orphan
--       (V1-V8, O1-O5);
--   D5  one exact target, the stored winner, late enrichment (T1-T8);
--   D6  the claim, the live lease and the shared status budget (C1-C9, B1-B5);
--   D7  late evidence settles an old target without reviving its parent
--       (T4-T6) and the fan-out a worker never closed (F1-F8);
--   grants and the function surface (G1-G4).
-- The two-session concurrency proof is the separate suite
-- tiktok_publish_attempts_races.sql; a single-session pass does not prove
-- concurrency.
BEGIN;

-- ---------------------------------------------------------------------------
-- Fixtures: two owners, TikTok accounts for each, one non-TikTok account, one
-- inactive TikTok account and one Facebook account for the fan-out cases.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  u_a uuid := '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a';
  u_b uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_a, 'tiktok-attempts-a@example.invalid'),
    (u_b, 'tiktok-attempts-b@example.invalid');

  INSERT INTO public.user_quotas
    (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
  VALUES
    (u_a, -1, -1, -1),
    (u_b, -1, -1, -1)
  ON CONFLICT (user_id) DO UPDATE SET
    max_posts_per_day = EXCLUDED.max_posts_per_day,
    max_posts_per_month = EXCLUDED.max_posts_per_month,
    max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;

  INSERT INTO public.social_accounts
    (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES
    ('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a', u_a, 'tiktok', 'tt-a', 'tt_a', 'tok-a', true),
    ('7a7a7a7a-bbbb-4111-8111-7a7a7a7a7a7a', u_a, 'instagram', 'ig-a', 'ig_a', 'tok-a-ig', true),
    ('7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a', u_a, 'tiktok', 'tt-a-off', 'tt_a_off', 'tok-a-off', false),
    ('7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a', u_a, 'facebook', 'fb-a', 'fb_a', 'tok-a-fb', true),
    ('7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b', u_b, 'tiktok', 'tt-b', 'tt_b', 'tok-b', true);

  -- One processing post per case, each with its own attempt clock. The fan-out
  -- cases use an attempt that is already past the quiescence boundary, so the
  -- recovery may close the scope. Every post carries the selection the
  -- composer wrote: the admission reads the intended scope from the database,
  -- never from the caller alone.
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, media_file_ids, metadata) VALUES
    ('7c000001-0000-4000-8000-000000000001', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt one', ARRAY['7d000001-0000-4000-8000-000000000001'::uuid, '7d000002-0000-4000-8000-000000000002'::uuid], jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000002-0000-4000-8000-000000000002', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt two', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000003-0000-4000-8000-000000000003', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt three', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000004-0000-4000-8000-000000000004', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt four', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000005-0000-4000-8000-000000000005', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt five', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000006-0000-4000-8000-000000000006', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt six', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000007-0000-4000-8000-000000000007', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt seven', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000008-0000-4000-8000-000000000008', u_b, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'foreign', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b'::uuid))),
    ('7c000009-0000-4000-8000-000000000009', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt nine', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000010-0000-4000-8000-000000000010', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt ten', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000011-0000-4000-8000-000000000011', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'fanout one', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000012-0000-4000-8000-000000000012', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'fanout two', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000013-0000-4000-8000-000000000013', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'fanout three', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000014-0000-4000-8000-000000000014', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'fanout four', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000015-0000-4000-8000-000000000015', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'fanout five', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000016-0000-4000-8000-000000000016', u_a, ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'review one', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000017-0000-4000-8000-000000000017', u_a, ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'review two', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000018-0000-4000-8000-000000000018', u_a, ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'review three', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid))),
    ('7c000019-0000-4000-8000-000000000019', u_a, ARRAY['tiktok','facebook'], 'processing', now() - interval '20 minutes', 'worker death', NULL, jsonb_build_object('selected_account_ids', jsonb_build_array('7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a'::uuid, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a'::uuid)));
END $$;

-- The canonical content the worker reads BEFORE video/init, and its digest.
CREATE OR REPLACE FUNCTION pg_temp.tiktok_expected_content(p_post_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT public.tiktok_publish_canonical_content(p)
  FROM public.posts p
 WHERE p.id = p_post_id;
$$;

CREATE OR REPLACE FUNCTION pg_temp.tiktok_expected_hash(p_post_id uuid)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT md5(pg_temp.tiktok_expected_content(p_post_id)::text);
$$;

-- The worker passes the identity it validated before video/init. The helper
-- reads it from the account row, exactly as the worker would have read it.
CREATE OR REPLACE FUNCTION pg_temp.tiktok_record(
  p_post uuid,
  p_acct uuid,
  p_started timestamptz,
  p_publish text,
  p_response jsonb DEFAULT '{}'::jsonb,
  p_content jsonb DEFAULT NULL,
  p_hash text DEFAULT NULL,
  p_targets uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT public.record_tiktok_publish_attempt(
    p_post, p_acct, p_started, p_publish, p_response, p_content, p_hash, p_targets,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
$$;

CREATE OR REPLACE FUNCTION pg_temp.tiktok_review_record(
  p_submission uuid,
  p_post uuid,
  p_acct uuid,
  p_started timestamptz,
  p_publish text,
  p_response jsonb DEFAULT '{}'::jsonb,
  p_content jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT public.record_tiktok_review_publish_attempt(
    p_submission, p_post, p_acct, p_started, p_publish, p_response, p_content, NULL, NULL,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
$$;

-- R1-R3: a valid registration writes exactly one pending attempt row.
DO $$
DECLARE
  v_post uuid := '7c000001-0000-4000-8000-000000000001';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_result jsonb;
  v_row public.platform_posts%ROWTYPE;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  v_result := pg_temp.tiktok_record(
    v_post, v_acct, v_started, 'publish-one',
    jsonb_build_object('account_username', 'tt_a', 'deferred', jsonb_build_object('next_check_at', now())),
    pg_temp.tiktok_expected_content(v_post)
  );

  ASSERT (v_result ->> 'recorded') = 'true', 'R1 a valid attempt is recorded';
  SELECT * INTO v_row FROM public.platform_posts WHERE id = (v_result ->> 'platform_post_id')::uuid;

  ASSERT v_row.status = 'pending' AND v_row.platform = 'tiktok',
    'R1 the row is a pending TikTok row';
  ASSERT v_row.platform_post_id = 'publish-one',
    'R1 the row carries the publish id in platform_post_id';
  ASSERT v_row.response_data ->> 'tiktok_publish_id' = 'publish-one',
    'R1 the row carries the publish id the webhook matches on';
  ASSERT NOT (v_row.response_data ? 'deferred'),
    'R2 a deferred key can never reach the row';
  ASSERT v_row.response_data #>> '{tiktok_attempt,attempt_started_at}' IS NOT NULL,
    'R3 the attempt identity is stored';
  ASSERT (v_row.response_data #>> '{tiktok_attempt,checks}')::integer = 0,
    'R3 the attempt starts with zero checks';
  ASSERT v_row.response_data #>> '{tiktok_attempt,content_hash}' = pg_temp.tiktok_expected_hash(v_post),
    'R3 the stored hash is the digest of the content the worker read';
  ASSERT v_row.response_data #>> '{tiktok_attempt,account_platform_user_id}' = 'tt-a',
    'R3 the stable account binding is stored';
  ASSERT public.youtube_upload_safe_timestamptz(v_row.response_data #>> '{tiktok_attempt,next_check_at}')
           BETWEEN now() + interval '2 minutes 50 seconds' AND now() + interval '3 minutes 10 seconds',
    'R3 the first check is about three minutes out';
  ASSERT public.youtube_upload_safe_timestamptz(v_row.response_data #>> '{tiktok_attempt,give_up_at}')
           BETWEEN now() + interval '23 hours 59 minutes' AND now() + interval '24 hours 1 minute',
    'R3 the horizon is 24 hours out';
  ASSERT (v_row.response_data ->> 'tiktok_attempt') NOT LIKE '%attempt one%',
    'R3 the row stores no caption';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R1 exactly one row exists for the destination';
END $$;

-- R4-R6: the refusals that must write nothing.
DO $$
DECLARE
  v_post uuid := '7c000001-0000-4000-8000-000000000001';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_foreign_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_ig_acct uuid := '7a7a7a7a-bbbb-4111-8111-7a7a7a7a7a7a';
  v_off_acct uuid := '7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a';
  v_foreign_post uuid := '7c000008-0000-4000-8000-000000000008';
  v_started timestamptz;
  v_refused boolean;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_record(v_post, v_foreign_acct, v_started, 'publish-x',
                                                 '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a foreign account is refused';

  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_record(v_post, v_ig_acct, v_started, 'publish-x',
                                                 '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a non-TikTok account is refused';

  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_record(v_foreign_post, v_acct, v_started, 'publish-x',
                                                 '{}'::jsonb, pg_temp.tiktok_expected_content(v_foreign_post));
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a foreign post is refused';

  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_record(v_post, v_acct, v_started, '',
                                                 '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'R5 an empty publish id is refused';

  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_record(v_post, v_acct, v_started, repeat('p', 257),
                                                 '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'R5 an over-long publish id is refused';

  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R4-R5 every refusal wrote nothing';

  -- An account that is no longer connected is refused before any byte.
  v_result := pg_temp.tiktok_record(v_post, v_off_acct, v_started, 'publish-off',
                                                   '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'account_inactive',
    'R5 an inactive account is refused';

  -- A re-bound account is refused: the token would upload to another identity.
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-rebound',
                                                   '{}'::jsonb, pg_temp.tiktok_expected_content(v_post),
                                                   NULL, NULL, 'tt-somebody-else');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'account_binding_changed',
    'R5 a re-bound account is refused';

  -- The attempt fence: a changed claim refuses, and a replay under a changed
  -- claim grants no second dispatch.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started - interval '5 minutes', 'publish-one',
                                                   '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_changed',
    'R6 a changed attempt refuses even the replay of its own publish id';

  UPDATE public.posts SET status = 'pending' WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-two',
                                                   '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_changed',
    'R6 a parent that left processing refuses the registration';
  UPDATE public.posts SET status = 'processing' WHERE id = v_post;

  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R6 the fence wrote nothing';
END $$;

-- M1-M9: the content, media order, platform settings and target scope the
-- worker read BEFORE init are compared under the parent lock.
DO $$
DECLARE
  v_post uuid := '7c000009-0000-4000-8000-000000000009';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_result jsonb;
  v_expected jsonb;
  v_before integer;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_expected := pg_temp.tiktok_expected_content(v_post);

  -- M1: no expected content at all is refused. A row whose hash was computed
  -- from whatever the post holds now proves nothing.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-unverified');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'content_unverified',
    'M1 a registration without an expected snapshot or digest is refused';

  -- M2: the canonical digest alone is accepted.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-hash',
                                                   '{}'::jsonb, NULL, pg_temp.tiktok_expected_hash(v_post));
  ASSERT (v_result ->> 'recorded') = 'true',
    'M2 the canonical digest is an accepted expected content';
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;

  -- M3: a wrong digest is refused.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-badhash',
                                                   '{}'::jsonb, NULL, md5('something else'));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'content_changed',
    'M3 a digest that does not match the post is refused';

  -- M4: a changed caption is refused.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-caption',
    '{}'::jsonb, jsonb_set(v_expected, '{caption}', '"a different caption"'::jsonb, true));
  ASSERT (v_result ->> 'reason') = 'content_changed',
    'M4 a changed caption is refused';

  -- M5: the media ORDER is part of the binding.
  UPDATE public.posts SET media_file_ids = ARRAY['7d000001-0000-4000-8000-000000000001'::uuid,
                                                 '7d000002-0000-4000-8000-000000000002'::uuid]
   WHERE id = v_post;
  v_expected := pg_temp.tiktok_expected_content(v_post);
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-order',
    '{}'::jsonb, jsonb_set(v_expected, '{media_file_ids}',
      to_jsonb(ARRAY['7d000002-0000-4000-8000-000000000002'::uuid,
                     '7d000001-0000-4000-8000-000000000001'::uuid]), true));
  ASSERT (v_result ->> 'reason') = 'content_changed',
    'M5 reordered media is refused: the digest is order sensitive';

  -- M6: a changed platform setting is refused.
  UPDATE public.posts SET metadata = metadata || jsonb_build_object('tiktok_privacy_level', 'SELF_ONLY') WHERE id = v_post;
  v_expected := pg_temp.tiktok_expected_content(v_post);
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-settings',
    '{}'::jsonb, jsonb_set(v_expected, '{metadata}',
      jsonb_build_object('tiktok_privacy_level', 'PUBLIC_TO_EVERYONE'), true));
  ASSERT (v_result ->> 'reason') = 'content_changed',
    'M6 a changed platform setting is refused';

  -- M7: an INTERNAL metadata key is normalised away on both sides, so the
  -- attempt bookkeeping the claim writes never looks like a content change.
  -- The durable attempt scope is enrolled here too, so M8 and M9 have a
  -- persisted scope to be compared against.
  UPDATE public.posts
     SET metadata = metadata || jsonb_build_object(
           'attempt_started_at', v_started,
           'attempt_target_account_ids', jsonb_build_array(v_acct))
   WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-normalised',
    '{}'::jsonb, v_expected);
  ASSERT (v_result ->> 'recorded') = 'true',
    'M7 internal attempt metadata is normalised on both sides';
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;

  -- M8: the intended target scope.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-scope',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL,
    ARRAY['7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a']::uuid[]);
  ASSERT (v_result ->> 'reason') = 'target_scope_mismatch',
    'M8 an account outside the intended target scope is refused';

  -- M9: the durable attempt scope of the post wins over a wider one.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-scope2',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL,
    ARRAY[v_acct, '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a']::uuid[]);
  ASSERT (v_result ->> 'reason') = 'target_scope_mismatch',
    'M9 the enrolled attempt scope must equal the scope the worker passes';

  v_before := (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post);
  ASSERT v_before = 0, 'M1-M9 no mismatch wrote a row';

  -- A post that does not target TikTok at all.
  UPDATE public.posts SET platforms = ARRAY['facebook'] WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-notintended',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'target_not_intended',
    'M10 a post that does not target TikTok is refused';
  UPDATE public.posts SET platforms = ARRAY['tiktok'] WHERE id = v_post;
END $$;

-- R7-R11: the replay, the destinations that forbid a re-upload, and the mixed
-- attempts that are refused instead of guessed.
DO $$
DECLARE
  v_post uuid := '7c000001-0000-4000-8000-000000000001';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_result jsonb;
  v_first uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  SELECT id INTO v_first FROM public.platform_posts WHERE post_id = v_post;

  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-one',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'replay'
         AND (v_result ->> 'platform_post_id')::uuid = v_first,
    'R7 a lost acknowledgement replays onto the same row';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R7 the replay wrote no second row';

  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-other',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_open',
    'R8 a pending destination forbids a second attempt';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R8 the refused attempt wrote nothing';

  -- R10: two rows carrying one publish id are mixed attempts.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'failed', 'publish-one',
          jsonb_build_object('tiktok_publish_id', 'publish-one'));
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-one',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'ambiguous_attempt',
    'R10 two rows carrying one publish id are refused, never guessed';
  DELETE FROM public.platform_posts WHERE post_id = v_post AND status = 'failed';
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post AND publish_id = 'publish-one';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000002-0000-4000-8000-000000000002';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id)
  VALUES (v_post, v_acct, 'tiktok', 'success', 'video-already-live');

  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-dup',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'already_published',
    'R9 a successful destination forbids a re-upload';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000003-0000-4000-8000-000000000003';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'failed', jsonb_build_object('publish_outcome', 'uncertain'));

  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-protected',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'outcome_protected',
    'R9 an uncertain destination forbids a re-upload';
END $$;

-- C1-C9: the claim hands out only due, unleased attempt rows of the right
-- owner, and every hand-back needs a LIVE lease.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_post_open uuid := '7c000004-0000-4000-8000-000000000004';
  v_post_legacy uuid := '7c000005-0000-4000-8000-000000000005';
  v_post_deferred uuid := '7c000006-0000-4000-8000-000000000006';
  v_post_stopped uuid := '7c000007-0000-4000-8000-000000000007';
  v_post_off uuid := '7c000010-0000-4000-8000-000000000010';
  v_started timestamptz;
  v_result jsonb;
  v_claimed uuid[];
  v_token uuid;
  v_row_id uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_open;
  v_result := pg_temp.tiktok_record(v_post_open, v_acct, v_started, 'publish-open',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post_open));
  -- Make it due now.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_check_at}', to_jsonb(now() - interval '1 minute'), true)
   WHERE id = (v_result ->> 'platform_post_id')::uuid;

  -- A legacy pending row: no tiktok_attempt, never claimed.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post_legacy, v_acct, 'tiktok', 'pending', jsonb_build_object('tiktok_publish_id', 'legacy-1'));

  -- An attempt row that was corrupted with a deferred key: this claim never
  -- takes it, so a poisoned row cannot be drained as a TikTok attempt.
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_deferred;
  v_result := pg_temp.tiktok_record(v_post_deferred, v_acct, v_started, 'publish-deferred',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post_deferred));
  UPDATE public.platform_posts
     SET response_data = jsonb_set(
           jsonb_set(response_data, '{tiktok_attempt,next_check_at}', to_jsonb(now() - interval '1 minute'), true),
           '{deferred}', jsonb_build_object('next_check_at', now() - interval '1 minute'), true)
   WHERE id = (v_result ->> 'platform_post_id')::uuid;

  -- A stopped row: the polling claim never takes it again, the event claim does.
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_stopped;
  v_result := pg_temp.tiktok_record(v_post_stopped, v_acct, v_started, 'publish-stopped',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post_stopped));
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('next_check_at', now() - interval '1 minute', 'polling_stopped_at', now()), true)
   WHERE id = (v_result ->> 'platform_post_id')::uuid;

  -- A row whose account was re-bound to another TikTok identity is not polled.
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_off;
  v_result := pg_temp.tiktok_record(v_post_off, v_acct, v_started, 'publish-rebound-row',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post_off));
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('next_check_at', now() - interval '1 minute',
                               'account_platform_user_id', 'tt-somebody-else'), true)
   WHERE id = (v_result ->> 'platform_post_id')::uuid;

  SELECT array_agg(platform_post_id) INTO v_claimed FROM public.claim_tiktok_publish_checks(10);
  ASSERT v_claimed = ARRAY[(SELECT id FROM public.platform_posts WHERE post_id = v_post_open)],
    format('C1 only the due attempt row is claimed (got %s)', v_claimed);

  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE post_id = v_post_open;
  ASSERT v_token IS NOT NULL, 'C2 the claim stamps a lease token';
  ASSERT (SELECT public.youtube_upload_safe_timestamptz(response_data #>> '{tiktok_attempt,claimed_until}') > now()
            FROM public.platform_posts WHERE post_id = v_post_open),
    'C2 the claim stamps a lease';

  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 0,
    'C3 a leased row is not claimed twice';

  -- C4: the lease-guarded hand-back.
  v_row_id := (SELECT id FROM public.platform_posts WHERE post_id = v_post_open);
  ASSERT NOT public.reschedule_tiktok_publish_check(
    v_row_id, gen_random_uuid(), now() + interval '5 minutes', 'pending'),
    'C4 a stale lease token writes nothing';
  -- A replay exception before the provider read moves this row out of the
  -- due batch without charging a check. Make it due again for the next poll.
  ASSERT public.reschedule_tiktok_publish_check(
    v_row_id, v_token, now() + interval '1 minute', 'row_failed', false),
    'C4 replay failure releases the lease';
  ASSERT NOT EXISTS (SELECT 1 FROM public.claim_tiktok_publish_checks(10)),
    'C4 a row in backoff cannot occupy the next polling batch';
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_check_at}', to_jsonb(now()))
   WHERE id = v_row_id;
  SELECT lease_token INTO STRICT v_token FROM public.claim_tiktok_publish_checks(10);
  ASSERT public.reschedule_tiktok_publish_check(
    v_row_id, v_token, now() + interval '5 minutes', 'pending'),
    'C4 the holder hands the row back';
  ASSERT (SELECT (response_data #>> '{tiktok_attempt,checks}')::integer = 1
            AND response_data #>> '{tiktok_attempt,lease_token}' IS NULL
            AND response_data #>> '{tiktok_attempt,last_observation}' = 'pending'
          FROM public.platform_posts WHERE post_id = v_post_open),
    'C4 the hand-back counts the check, clears the lease and stores the observation';
  ASSERT (SELECT public.youtube_upload_safe_timestamptz(response_data #>> '{tiktok_attempt,next_check_at}')
            BETWEEN now() + interval '4 minutes 50 seconds' AND now() + interval '5 minutes 10 seconds'
          FROM public.platform_posts WHERE post_id = v_post_open),
    'C4 a five-minute backoff is kept';

  -- C5: an EXPIRED lease that was not replaced belongs to nobody.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('lease_token', gen_random_uuid()::text,
                               'claimed_until', now() - interval '1 minute'), true)
   WHERE id = v_row_id;
  ASSERT NOT public.reschedule_tiktok_publish_check(
    v_row_id,
    (SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid FROM public.platform_posts WHERE id = v_row_id),
    now() + interval '5 minutes', 'pending'),
    'C5 an expired lease writes nothing even with its own token';
  ASSERT NOT public.stop_tiktok_publish_polling(
    v_row_id,
    (SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid FROM public.platform_posts WHERE id = v_row_id),
    'pending'),
    'C5 an expired lease cannot stop the polling either';
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('claimed_until', NULL, 'lease_token', NULL), true)
   WHERE id = v_row_id;

  -- C6: a token that answered invalid is not polled again until the account row moves.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}',
         (response_data -> 'tiktok_attempt') || jsonb_build_object(
           'next_check_at', now() - interval '1 minute',
           'last_observation', 'unavailable:TOKEN_INVALID',
           'last_check_at', now()), true)
   WHERE post_id = v_post_open;
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 0,
    'C6 an invalid token is not polled again';

  -- The account row moves (its trigger stamps updated_at with now()), so the
  -- stored observation is older than the account row and the poll reopens.
  UPDATE public.social_accounts SET platform_username = platform_username WHERE id = v_acct;
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,last_check_at}',
         to_jsonb(now() - interval '1 hour'), true)
   WHERE post_id = v_post_open;
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 1,
    'C6 a changed account row reopens the poll';

  -- C7: the deferred claim never picks a natural attempt row up (the record
  -- function strips the key), and the poisoned row is removed first so this
  -- assertion is about the rows a real registration produces.
  DELETE FROM public.platform_posts WHERE post_id = v_post_deferred;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post_deferred;
  ASSERT (SELECT count(*)
            FROM public.claim_deferred_publishes(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.post_id IN (v_post_open, v_post_legacy, v_post_stopped, v_post_off)) = 0,
    'C7 claim_deferred_publishes never returns a TikTok attempt row';

  -- C8: a foreign account is never claimed.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}',
         (response_data -> 'tiktok_attempt') || jsonb_build_object('claimed_until', NULL, 'lease_token', NULL), true)
   WHERE post_id = v_post_open;
  UPDATE public.social_accounts SET user_id = '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b' WHERE id = v_acct;
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 0,
    'C8 a row whose account changed owner is never claimed';
  UPDATE public.social_accounts SET user_id = '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a' WHERE id = v_acct;

  -- C9: the two carriers of the publish id have to agree.
  UPDATE public.platform_posts
     SET platform_post_id = 'something-else'
   WHERE post_id = v_post_open;
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 0,
    'C9 a row whose two publish id carriers disagree is not polled';
  UPDATE public.platform_posts SET platform_post_id = 'publish-open' WHERE post_id = v_post_open;
END $$;

-- E1-E6: the saved-event work stays reachable after the polling cutoff, with
-- no provider call in the claim itself.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_post_stopped uuid := '7c000007-0000-4000-8000-000000000007';
  v_post_off uuid := '7c000010-0000-4000-8000-000000000010';
  v_post_open uuid := '7c000004-0000-4000-8000-000000000004';
  v_stopped_id uuid;
  v_off_id uuid;
  v_claimed uuid[];
  v_token uuid;
  v_before integer;
BEGIN
  SELECT id INTO v_stopped_id FROM public.platform_posts WHERE post_id = v_post_stopped;
  SELECT id INTO v_off_id FROM public.platform_posts WHERE post_id = v_post_off;

  -- Both rows are due for an event look.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,next_event_check_at}',
         to_jsonb(now() - interval '1 minute'), true)
   WHERE id IN (v_stopped_id, v_off_id);

  -- E1: a stopped row with a saved, unapplied event IS event work.
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  VALUES ('post.publish.complete', 'tt-a', 'publish-stopped', 1000);

  v_before := (SELECT count(*) FROM public.claim_tiktok_publish_checks(10));
  ASSERT v_before = 0 OR v_before = 1,
    'E1 the polling claim is unaffected by the event table';

  SELECT array_agg(platform_post_id) INTO v_claimed FROM public.claim_tiktok_publish_event_work(10);
  ASSERT v_claimed @> ARRAY[v_stopped_id],
    format('E1 a stopped row with an unapplied event is event work (got %s)', v_claimed);
  ASSERT NOT (v_claimed @> ARRAY[v_off_id]),
    'E1 a re-bound row with no event and no horizon is not claimed';

  -- E2: the event claim shares the lease with the polling claim.
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)
            WHERE platform_post_id = v_stopped_id) = 0,
    'E2 a row leased by the event claim is not polled';

  -- E3: the event hand-back needs the same LIVE lease.
  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_stopped_id;
  ASSERT NOT public.reschedule_tiktok_publish_event_check(v_stopped_id, gen_random_uuid(),
                                                          now() + interval '5 minutes', 'none'),
    'E3 a stale token writes no event hand-back';
  ASSERT public.reschedule_tiktok_publish_event_check(v_stopped_id, v_token,
                                                      now() + interval '5 minutes', 'none'),
    'E3 the holder hands the event work back';
  ASSERT (SELECT (response_data #>> '{tiktok_attempt,event_checks}')::integer = 1
            AND response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NOT NULL
          FROM public.platform_posts WHERE id = v_stopped_id),
    'E3 the event hand-back counts its own check and never reopens the polling';

  -- E4: an event hand-back never clears the stop marker and the row is not
  -- polled again.
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)
            WHERE platform_post_id = v_stopped_id) = 0,
    'E4 a stopped row is never polled again';

  -- E5: the horizon alone makes a stopped-free row event work, so the pass can
  -- stop the polling and alert even when no event ever arrives.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('next_event_check_at', now() - interval '1 minute',
                               'give_up_at', now() - interval '1 minute',
                               'last_observation', 'unavailable:TOKEN_INVALID',
                               'last_check_at', now(),
                               'claimed_until', NULL, 'lease_token', NULL), true)
   WHERE id = v_off_id;
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('account_platform_user_id', 'tt-a'), true)
   WHERE id = v_off_id;
  SELECT array_agg(platform_post_id) INTO v_claimed FROM public.claim_tiktok_publish_event_work(10);
  ASSERT v_claimed @> ARRAY[v_off_id],
    'E5 a row past the horizon with an invalid token is event work';

  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_off_id;
  ASSERT public.stop_tiktok_publish_polling(v_off_id, v_token, 'unavailable:TOKEN_INVALID'),
    'E5 the horizon stops the polling of an invalid-token row';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_off_id) = 'pending',
    'E5 the row stays pending: the horizon never invents a failure';
  ASSERT (SELECT response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NOT NULL
            FROM public.platform_posts WHERE id = v_off_id),
    'E5 the stop is recorded';

  -- E6: a legacy row is never event work.
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_event_work(10) e
            JOIN public.platform_posts pp ON pp.id = e.platform_post_id
           WHERE NOT (pp.response_data ? 'tiktok_attempt')) = 0,
    'E6 a legacy row is never adopted';
END $$;

-- B1-B5: the shared status-query budget, capped at thirty.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_other uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_i integer;
BEGIN
  FOR v_i IN 1..30 LOOP
    ASSERT public.reserve_tiktok_status_query(v_acct, 30),
      format('B1 query %s is reserved', v_i);
  END LOOP;
  ASSERT NOT public.reserve_tiktok_status_query(v_acct, 30),
    'B2 the 31st query in the minute is refused';
  ASSERT public.reserve_tiktok_status_query(v_other, 30),
    'B3 the budget is per token';
  ASSERT NOT public.reserve_tiktok_status_query(NULL, 30),
    'B3 a missing account is refused without an exception';

  UPDATE public.tiktok_status_query_budget
     SET window_started_at = now() - interval '61 seconds'
   WHERE social_account_id = v_acct;
  ASSERT public.reserve_tiktok_status_query(v_acct, 30),
    'B4 the window resets after a minute';

  -- B5: the ceiling is thirty whatever the caller asks for.
  FOR v_i IN 1..29 LOOP
    ASSERT public.reserve_tiktok_status_query(v_acct, 300),
      format('B5 query %s is reserved under a caller limit of 300', v_i);
  END LOOP;
  ASSERT NOT public.reserve_tiktok_status_query(v_acct, 300),
    'B5 a caller limit of 300 buys thirty queries, not three hundred';
END $$;

-- H1-H5: the horizon stops polling and keeps the row pending and retry-blocked.
DO $$
DECLARE
  v_post uuid := '7c000004-0000-4000-8000-000000000004';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_row_id uuid;
  v_token uuid;
BEGIN
  SELECT id INTO v_row_id FROM public.platform_posts WHERE post_id = v_post;
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}',
         (response_data -> 'tiktok_attempt') || jsonb_build_object(
           'next_check_at', now() - interval '1 minute',
           'give_up_at', now() - interval '1 minute',
           'last_observation', 'pending',
           'claimed_until', NULL, 'lease_token', NULL), true)
   WHERE id = v_row_id;

  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_row_id;
  ASSERT v_token IS NULL, 'H1 the stopped row carries no lease';

  -- Claim it, then stop it under that lease.
  PERFORM public.claim_tiktok_publish_checks(10);
  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_row_id;

  ASSERT NOT public.stop_tiktok_publish_polling(v_row_id, gen_random_uuid(), 'pending'),
    'H2 a stale lease token cannot stop polling';
  ASSERT public.stop_tiktok_publish_polling(v_row_id, v_token, 'pending'),
    'H3 the holder stops polling';

  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'pending',
    'H4 the row stays pending: the horizon never invents a failure';
  ASSERT (SELECT response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NOT NULL
            FROM public.platform_posts WHERE id = v_row_id),
    'H4 the stop is recorded';
  ASSERT public.post_retry_block_reason(v_post, v_acct) = 'publish_in_flight',
    'H5 a stopped row keeps the destination retry-blocked';
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10)) = 0,
    'H5 a stopped row is never claimed again';
END $$;

-- T1-T8: one exact target, the stored winner, late enrichment, and the
-- parents that are never revived.
DO $$
DECLARE
  v_post uuid := '7c000005-0000-4000-8000-000000000005';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_foreign_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_row_id uuid;
  v_started timestamptz;
  v_result jsonb;
  v_refused boolean;
BEGIN
  -- The legacy row of C1 becomes an attempt row for this case.
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-settle',
    jsonb_build_object('account_username', 'tt_a'), pg_temp.tiktok_expected_content(v_post));
  v_row_id := (v_result ->> 'platform_post_id')::uuid;

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'another-publish', v_acct, 'success');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'T1 a different publish id is refused';

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'publish-settle', v_foreign_acct, 'success');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'T1 a different account is refused';

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'publish-settle', v_acct, 'pending');
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'T1 a non-terminal status is refused';

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'publish-settle', v_acct, NULL);
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'T1 a NULL terminal status is refused';

  -- A recovery pass that lost its lease writes nothing.
  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'publish-settle', v_acct, 'success',
                                                   NULL, NULL, NULL, NULL, gen_random_uuid());
  ASSERT (v_result ->> 'settled') = 'false' AND (v_result ->> 'reason') = 'stale_lease',
    'T1 a stale lease token settles nothing';

  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'pending',
    'T1 every refusal left the row pending';

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'publish-settle', v_acct, 'success');
  ASSERT (v_result ->> 'settled') = 'true' AND (v_result ->> 'parent_rolled_up') = 'true',
    'T2 a current attempt settles through the shared settlement';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'success',
    'T2 the row is success';
  ASSERT (SELECT response_data ->> 'account_username' = 'tt_a'
            AND response_data ->> 'tiktok_publish_id' = 'publish-settle'
            AND response_data #>> '{tiktok_attempt,settled_status}' = 'success'
          FROM public.platform_posts WHERE id = v_row_id),
    'T2 the settlement keeps the stored document and marks the attempt';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    'T2 the parent rolls up once every destination is settled';

  -- T3: the stored winner, and a later public id that only enriches.
  v_result := public.settle_tiktok_publish_attempt(
    v_row_id, 'publish-settle', v_acct, 'success', 'video-777',
    'https://www.tiktok.com/@tt_a/video/video-777');
  ASSERT (v_result ->> 'settled') = 'false' AND (v_result ->> 'reason') = 'already_terminal',
    'T3 a second settle reads the stored winner instead of settling again';
  ASSERT (SELECT platform_post_id = 'video-777'
            AND platform_post_url = 'https://www.tiktok.com/@tt_a/video/video-777'
          FROM public.platform_posts WHERE id = v_row_id),
    'T3 a later public id enriches the stored success';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    'T3 the parent is not rolled up a second time';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000006-0000-4000-8000-000000000006';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_row_id uuid;
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-late',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  v_row_id := (v_result ->> 'platform_post_id')::uuid;

  -- The attempt is replaced: a new claim owns the parent now.
  UPDATE public.posts SET processing_started_at = now() WHERE id = v_post;

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'publish-late', v_acct, 'success', 'video-late');
  ASSERT (v_result ->> 'settled') = 'true' AND (v_result ->> 'parent_rolled_up') = 'false',
    'T4 a replaced parent is never revived by late evidence';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'success',
    'T4 the old target still records the truth';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'T4 the parent keeps the status its current attempt owns';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000007-0000-4000-8000-000000000007';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_row_id uuid;
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-edited',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  v_row_id := (v_result ->> 'platform_post_id')::uuid;

  -- The owner edits the post while the attempt is open.
  UPDATE public.posts SET caption = 'edited after the upload started' WHERE id = v_post;

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'publish-edited', v_acct, 'failed',
                                                   NULL, NULL, 'TikTok publish failed: reason');
  ASSERT (v_result ->> 'settled') = 'true' AND (v_result ->> 'parent_rolled_up') = 'false',
    'T5 an edited parent is never revived by late evidence';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'failed',
    'T5 the row records the authoritative failure';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'T5 the parent is left alone';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000009-0000-4000-8000-000000000009';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_row_id uuid;
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  DELETE FROM public.platform_posts WHERE post_id = v_post;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post;
  UPDATE public.posts SET caption = 'failed parent' WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-failed-parent',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  v_row_id := (v_result ->> 'platform_post_id')::uuid;

  -- The parent of the SAME attempt is already failed. Late success evidence
  -- records the truth of the row and must never roll the parent back.
  UPDATE public.posts SET status = 'failed' WHERE id = v_post;

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'publish-failed-parent', v_acct, 'success',
                                                   'video-rollback');
  ASSERT (v_result ->> 'settled') = 'true' AND (v_result ->> 'parent_rolled_up') = 'false',
    'T6 a failed parent of the same attempt is never rolled up';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'success',
    'T6 the row records the authoritative success';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'failed',
    'T6 the failed parent is never rolled back to completed';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000008-0000-4000-8000-000000000008';
  v_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_row_id uuid;
  v_result jsonb;
  v_refused boolean;
BEGIN
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'pending', jsonb_build_object('tiktok_publish_id', 'legacy-settle'))
  RETURNING id INTO v_row_id;

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'legacy-settle', v_acct, 'success');
  ASSERT (v_result ->> 'settled') = 'true',
    'T7 a legacy row settles exactly as it does today';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'success',
    'T7 the legacy row is success';

  -- T8: two rows of one destination carrying one publish id are refused.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'pending', jsonb_build_object('tiktok_publish_id', 'legacy-mixed'))
  RETURNING id INTO v_row_id;
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'failed', jsonb_build_object('tiktok_publish_id', 'legacy-mixed'));

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'legacy-mixed', v_acct, 'success');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'T8 a publish id that matches two rows of the destination is refused';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'pending',
    'T8 the ambiguous target is left pending';
END $$;

-- F1-F8: the fan-out a worker never closed (D7).
DO $$
DECLARE
  v_post uuid := '7c000011-0000-4000-8000-000000000011';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_enrolled jsonb;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
  v_settled jsonb;
  v_claim jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  -- The REAL enrolment the worker performs before any provider call.
  v_enrolled := public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  ASSERT (v_enrolled ->> 'enrolled') = 'true',
    'F1 the attempt scope is enrolled before the provider call';

  -- The worker registers the TikTok attempt and dies before the first byte.
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-fanout',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  ASSERT (v_recorded ->> 'recorded') = 'true', 'F1 the attempt row is recorded';
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  -- The recovery closes the scope: the Facebook destination has NO row, so its
  -- outcome is unknown and it is terminalised with the non-retryable marker.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'recovered') = 'true',
    format('F2 the unclosed fan-out is recovered (got %s)', v_recovery);
  ASSERT (v_recovery -> 'unknown_account_ids') ? v_fb::text,
    'F2 the destination without a row is reported as unknown';
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND social_account_id = v_fb
             AND status = 'failed'
             AND response_data ->> 'publish_outcome' = 'uncertain') = 1,
    'F2 an unknown destination is closed as non-retryable, never republished';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'F2 nothing was republished: one row per destination';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,fanout_closed}' FROM public.posts WHERE id = v_post) = 'true',
    'F2 the fan-out is closed';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,ready}' FROM public.posts WHERE id = v_post) = 'false',
    'F2 the closure is not ready while the TikTok row is pending';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'F2 the parent waits for the pending row';

  -- The evidence arrives: the row settles and the already-closed fan-out
  -- finishes. Exactly ONE final notification.
  v_settled := public.settle_tiktok_publish_attempt(v_row_id, 'publish-fanout', v_acct, 'failed',
                                                    NULL, NULL, 'TikTok publish failed: reason');
  ASSERT (v_settled ->> 'settled') = 'true', 'F3 the attempt settles';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'failed',
    'F3 the parent reaches a finite outcome';

  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'true',
    'F4 the final notification is claimable exactly once';
  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'false',
    'F4 a second notification claim is refused';

  -- A second recovery changes nothing.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'parent_not_processing',
    'F5 a recovery on a settled parent is refused';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'F5 the recovery wrote nothing';

  -- The partner outbox: the emit path runs and enqueues nothing for an
  -- account with no subscription, and a second settle adds nothing either.
  ASSERT (v_settled ->> 'enqueued') = '0',
    'F6 the outbox enqueued nothing for an account with no subscription';
  ASSERT (SELECT count(*) FROM public.partner_webhook_deliveries
           WHERE event_occurrence_id LIKE '%:' || v_row_id::text) = 0,
    'F6 no outbox row was written';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000012-0000-4000-8000-000000000012';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
  v_row_id uuid;
  v_fb_row uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);

  -- A COMPLETED sibling: the worker published to Facebook and recorded it, then
  -- died after the last TikTok byte and before the closure.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id)
  VALUES (v_post, v_fb, 'facebook', 'success', 'fb-1')
  RETURNING id INTO v_fb_row;

  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-fanout2',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  v_settled := public.settle_tiktok_publish_attempt(v_row_id, 'publish-fanout2', v_acct, 'success',
                                                    'video-fanout2');
  ASSERT (v_settled ->> 'settled') = 'true', 'F7 the attempt settles';
  ASSERT (v_settled ->> 'parent_rolled_up') = 'true',
    'F7 the unclosed fan-out is recovered inside the settlement';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    'F7 the parent completes with its completed sibling';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_fb_row) = 'success',
    'F7 the completed sibling is preserved, not rewritten';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'F7 no destination was republished';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,ready}' FROM public.posts WHERE id = v_post) = 'true',
    'F7 exactly one final notification is readied';
END $$;

-- F9: the RESTORE the worker performs at the end of its run. A restore of the
-- SAME attempt must neither lose a pending notice nor reset a consumed one.
DO $$
DECLARE
  v_post uuid := '7c000012-0000-4000-8000-000000000012';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_row_id uuid;
  v_restored jsonb;
  v_settled jsonb;
  v_recovery jsonb;
  v_claim jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  SELECT id INTO v_row_id FROM public.platform_posts
   WHERE post_id = v_post AND platform = 'tiktok';

  v_restored := public.restore_legacy_pending_post(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), true);
  ASSERT (v_restored ->> 'restored') = 'true',
    format('F9 the worker restores the rolled-up parent (got %s)', v_restored);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'F9 the parent is processing again';
  ASSERT (SELECT metadata ? 'legacy_notification_candidate' FROM public.posts WHERE id = v_post),
    'F9 the restore of the same attempt keeps the pending notice';

  v_settled := public.settle_tiktok_publish_attempt(v_row_id, 'publish-fanout2', v_acct, 'success');
  ASSERT (v_settled ->> 'reason') = 'already_terminal',
    'F9 the restored parent never settles the same row twice';

  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'reclosed',
    format('F9 the frozen scope is closed again (got %s)', v_recovery);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    'F9 the parent reaches its finite outcome again';

  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'true',
    'F9 the pending notice survived the restore and is claimable';
  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'false',
    'F9 the notice is delivered exactly once';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'F9 the restore wrote no row';
END $$;

-- F10: a late worker must preserve both final outcomes after delivery.
DO $$
DECLARE
  v_post uuid;
  v_status text;
  v_started timestamptz;
  v_row_id uuid;
  v_restored jsonb;
  v_recovery jsonb;
  v_claim jsonb;
BEGIN
  FOR v_post, v_status IN VALUES
    ('7c000011-0000-4000-8000-000000000011'::uuid, 'failed'),
    ('7c000012-0000-4000-8000-000000000012'::uuid, 'completed')
  LOOP
    SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
    SELECT id INTO v_row_id FROM public.platform_posts
     WHERE post_id = v_post AND platform = 'tiktok';

    v_restored := public.restore_legacy_pending_post(
      v_post, v_started, pg_temp.tiktok_expected_content(v_post), v_status = 'completed');
    ASSERT (SELECT status FROM public.posts WHERE id = v_post) = v_status,
      format('F10 the delivered %s post must stay terminal', v_status);
    ASSERT v_restored @> jsonb_build_object('restored', false, 'reason', 'candidate_already_consumed',
                                           'current_status', v_status),
      format('F10 the worker receives the terminal status (got %s)', v_restored);
    ASSERT (SELECT metadata #>> '{legacy_notification_candidate,consumed}' FROM public.posts WHERE id = v_post) = 'true',
      'F10 the consumed marker survives the restore';

    v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
    ASSERT (v_recovery ->> 'reason') = 'parent_not_processing',
      format('F10 fan-out recovery leaves the terminal parent alone (got %s)', v_recovery);

    v_claim := public.claim_legacy_notification_candidate(
      v_post, v_started, pg_temp.tiktok_expected_content(v_post));
    ASSERT (v_claim ->> 'claimed') = 'false',
      'F10 the restore never resets an already delivered notice';
  END LOOP;
END $$;

DO $$
DECLARE
  v_post uuid := '7c000013-0000-4000-8000-000000000013';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-fanout3',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  -- The parent is CANCELLED: the owner stopped the post.
  UPDATE public.posts SET status = 'failed' WHERE id = v_post;
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'parent_not_processing',
    'F8 a cancelled parent is never recovered';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'F8 the cancelled parent wrote nothing';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000014-0000-4000-8000-000000000014';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recovery jsonb;
  v_recorded jsonb;
  v_row_id uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-fanout4',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  -- The owner EDITS the post: the content fence refuses the recovery.
  UPDATE public.posts SET caption = 'edited while the worker was dead' WHERE id = v_post;
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'content_changed',
    'F8 an edited parent is never recovered';

  -- A REPLACED attempt owns the parent now.
  UPDATE public.posts SET caption = 'fanout four', processing_started_at = now() WHERE id = v_post;
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'stale_attempt',
    'F8 a replaced parent is never recovered';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000015-0000-4000-8000-000000000015';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recovery jsonb;
  v_recorded jsonb;
  v_row_id uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-fanout5',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  -- A destination that still holds a PENDING row of ANOTHER attempt is not
  -- this attempt's business: the scope is refused, not frozen. The row is
  -- older than this attempt, so it belongs to no attempt of this one.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, created_at)
  VALUES (v_post, v_fb, 'facebook', 'pending', 'fb-foreign', now() - interval '2 hours');

  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'foreign_attempt_pending',
    'F8 a destination that another attempt still owns is refused';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'F8 the refusal wrote no second row for that destination';
END $$;

-- V1-V8: the atomic review submission + attempt (D3).
DO $$
DECLARE
  v_post uuid := '7c000016-0000-4000-8000-000000000016';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_draft uuid := '7e000001-0000-4000-8000-000000000001';
  v_submission uuid := '7f000001-0000-4000-8000-000000000001';
  v_started timestamptz;
  v_result jsonb;
  v_row_id uuid;
  v_refused boolean;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id, state, caption)
  VALUES (v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 'submitted', 'review one');
  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode, time_zone,
     snapshot, consented_at, dispatch_state)
  VALUES
    (v_submission, v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 1,
     '7f100001-0000-4000-8000-000000000001', v_post, 'now', 'UTC',
     jsonb_build_object('caption', 'review one'), now(), 'publishing');

  v_result := pg_temp.tiktok_review_record(
    v_submission, v_post, v_acct, v_started, 'publish-review',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));

  ASSERT (v_result ->> 'recorded') = 'true' AND (v_result ->> 'submission_recorded') = 'true',
    'V1 the submission and the attempt are written in one call';
  v_row_id := (v_result ->> 'platform_post_id')::uuid;
  ASSERT (SELECT provider_publish_id FROM public.tiktok_review_submissions WHERE id = v_submission) = 'publish-review',
    'V1 the submission carries the publish id';
  ASSERT (SELECT response_data ->> 'tiktok_publish_id' FROM public.platform_posts WHERE id = v_row_id) = 'publish-review',
    'V1 the attempt row carries the same publish id';

  -- V2: a lost acknowledgement replays onto the same row and the same submission.
  v_result := pg_temp.tiktok_review_record(
    v_submission, v_post, v_acct, v_started, 'publish-review',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'replay' AND (v_result ->> 'platform_post_id')::uuid = v_row_id,
    'V2 a lost acknowledgement replays onto the same row';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'V2 the replay wrote no second row';

  -- V3: a DIFFERENT publish id for the same submission is refused.
  v_result := pg_temp.tiktok_review_record(
    v_submission, v_post, v_acct, v_started, 'publish-review-other',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'submission_publish_id_conflict',
    'V3 a submission cannot be re-pointed at another publish id';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'V3 the refusal wrote nothing';

  -- V4: a submission that names ANOTHER post is an identity fact and raises.
  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_review_record(
      v_submission, '7c000017-0000-4000-8000-000000000017', v_acct, v_started, 'publish-review',
      '{}'::jsonb, pg_temp.tiktok_expected_content('7c000017-0000-4000-8000-000000000017'));
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'V4 a submission paired with another post is refused';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000017-0000-4000-8000-000000000017';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_draft uuid := '7e000002-0000-4000-8000-000000000002';
  v_old uuid := '7f000002-0000-4000-8000-000000000002';
  v_new uuid := '7f000003-0000-4000-8000-000000000003';
  v_started timestamptz;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id, state, caption)
  VALUES (v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 'submitted', 'review two');
  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode, time_zone,
     snapshot, consented_at, dispatch_state)
  VALUES
    (v_old, v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 1,
     '7f100002-0000-4000-8000-000000000002', v_post, 'now', 'UTC',
     jsonb_build_object('caption', 'review two'), now() - interval '1 hour', 'unknown'),
    (v_new, v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 2,
     '7f100003-0000-4000-8000-000000000003', v_post, 'now', 'UTC',
     jsonb_build_object('caption', 'review two'), now(), 'publishing');

  -- V5: the SUPERSEDED submission of a reopened draft is refused.
  v_result := pg_temp.tiktok_review_record(
    v_old, v_post, v_acct, v_started, 'publish-stale',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'submission_superseded',
    'V5 a reopened submission is refused';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 0,
    'V5 the stale submission wrote nothing';
  ASSERT (SELECT provider_publish_id IS NULL FROM public.tiktok_review_submissions WHERE id = v_old),
    'V5 the stale submission was not stamped';

  -- V6: a submission that is not dispatching is refused.
  UPDATE public.tiktok_review_submissions SET dispatch_state = 'dispatched' WHERE id = v_new;
  v_result := pg_temp.tiktok_review_record(
    v_new, v_post, v_acct, v_started, 'publish-not-dispatching',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'submission_not_dispatching',
    'V6 a submission that is not dispatching is refused';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000018-0000-4000-8000-000000000018';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_draft uuid := '7e000003-0000-4000-8000-000000000003';
  v_submission uuid := '7f000004-0000-4000-8000-000000000004';
  v_started timestamptz;
  v_result jsonb;
  v_refused boolean;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id, state, caption)
  VALUES (v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 'submitted', 'review three');
  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode, time_zone,
     snapshot, consented_at, dispatch_state, provider_publish_id)
  VALUES
    (v_submission, v_draft, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_acct, 1,
     '7f100004-0000-4000-8000-000000000004', v_post, 'now', 'UTC',
     jsonb_build_object('caption', 'review three'), now(), 'unknown', 'publish-orphan');

  -- V7: a missing submission is a refusal, not an exception.
  v_result := pg_temp.tiktok_review_record(
    '7f000009-0000-4000-8000-000000000009', v_post, v_acct, v_started, 'publish-missing',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'reason') = 'submission_not_found',
    'V7 an unknown submission is refused';

  -- V8: the pairing is an identity fact and raises.
  v_refused := false;
  BEGIN
    PERFORM pg_temp.tiktok_review_record(
      v_submission, v_post, '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b', v_started, 'publish-orphan',
      '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'V8 a submission paired with a foreign account is refused';
END $$;

-- O1-O5: the guarded review orphan, with the submission it answers for.
DO $$
DECLARE
  v_post uuid := '7c000018-0000-4000-8000-000000000018';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_submission uuid := '7f000004-0000-4000-8000-000000000004';
  v_result jsonb;
  v_refused boolean;
  v_row_id uuid;
BEGIN
  -- O1: the submission's publish id has to be the one being settled.
  v_result := public.settle_tiktok_orphan_publish(v_submission, v_post, v_acct, 'another-publish', 'success');
  ASSERT (v_result ->> 'settled') = 'false' AND (v_result ->> 'reason') = 'submission_publish_id_mismatch',
    'O1 an orphan settles only the publish id its submission carries';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 0,
    'O1 the mismatch wrote nothing';

  -- O2: a foreign account is refused.
  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_orphan_publish(v_submission, v_post,
                                                '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b',
                                                'publish-orphan', 'success');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'O2 a foreign account is refused';

  -- O3: a NULL terminal status is refused.
  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_orphan_publish(v_submission, v_post, v_acct, 'publish-orphan', NULL);
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'O3 a NULL terminal status is refused';

  -- O4: the orphan settles under the parent lock when no row exists.
  v_result := public.settle_tiktok_orphan_publish(v_submission, v_post, v_acct, 'publish-orphan',
                                                  'success', 'video-orphan');
  ASSERT (v_result ->> 'settled') = 'true',
    'O4 an orphan with no row settles under the parent lock';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform = 'tiktok') = 1,
    'O4 the orphan wrote exactly one row';
  v_row_id := (SELECT id FROM public.platform_posts WHERE post_id = v_post AND platform = 'tiktok');

  -- O5: an orphan never creates a second row for a destination that has one.
  v_result := public.settle_tiktok_orphan_publish(v_submission, v_post, v_acct, 'publish-orphan', 'success');
  ASSERT (v_result ->> 'settled') = 'false' AND (v_result ->> 'reason') = 'target_exists',
    'O5 an orphan never creates a second row for a destination that already has one';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform = 'tiktok') = 1,
    'O5 the guard held';
END $$;

DO $$
DECLARE
  v_post uuid := '7c000016-0000-4000-8000-000000000016';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_submission uuid := '7f000001-0000-4000-8000-000000000001';
  v_result jsonb;
BEGIN
  -- The destination already has its attempt row, so the orphan is refused.
  v_result := public.settle_tiktok_orphan_publish(v_submission, v_post, v_acct, 'publish-review', 'success');
  ASSERT (v_result ->> 'reason') = 'target_exists',
    'O5 the orphan of a recorded attempt never writes a second row';
END $$;

-- W1-W7: an early webhook settles the row, the worker dies before it closes
-- the fan-out, and the generic sweep runs BEFORE the TikTok cron.
DO $$
DECLARE
  v_post uuid := '7c000019-0000-4000-8000-000000000019';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
  v_sweep jsonb;
  v_recovery jsonb;
  v_claim jsonb;
  v_row_id uuid;
BEGIN
  -- The attempt is 20 minutes old and the worker is treated as still alive.
  CREATE OR REPLACE FUNCTION public.tiktok_publish_attempt_quiet_after()
  RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp
  AS $quiet$ SELECT interval '1 hour'; $quiet$;

  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post),
    ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-worker-death',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  -- The early webhook settles the row BEFORE the worker closes the fan-out.
  v_settled := public.settle_tiktok_publish_attempt(
    v_row_id, 'publish-worker-death', v_acct, 'success', 'video-worker-death');
  ASSERT (v_settled ->> 'settled') = 'true', 'W1 the early webhook settles the row';
  ASSERT (v_settled #>> '{fanout_recovery,reason}') = 'attempt_may_still_be_running',
    'W1 the fan-out is not closed while the worker may still be writing';

  -- The worker dies. Neither publish claim returns the terminal row.
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_checks(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.post_id = v_post) = 0,
    'W2 the polling claim does not return a settled row';
  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_event_work(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.post_id = v_post) = 0,
    'W2 the event claim does not return a settled row';

  -- The generic sweep runs BEFORE the TikTok cron.
  v_sweep := public.sweep_stale_processing_posts(interval '10 seconds');
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND platform = 'facebook') = 0,
    'W3 no retryable row is written for the unknown sibling';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'W3 the parent is not closed without its candidate';
  ASSERT (SELECT metadata ? 'legacy_notification_candidate' FROM public.posts WHERE id = v_post),
    'W3 the notification candidate survives';

  -- The first cron arrives after twenty minutes: the quiet boundary has passed.
  CREATE OR REPLACE FUNCTION public.tiktok_publish_attempt_quiet_after()
  RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp
  AS $quiet$ SELECT interval '150 seconds'; $quiet$;

  ASSERT (SELECT count(*) FROM public.claim_tiktok_publish_fanout_work(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.post_id = v_post) = 1,
    'W4 the fan-out claim hands out the settled row on its own';

  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'recovered') = 'true',
    format('W5 the fan-out is recovered (got %s)', v_recovery);
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND platform = 'facebook'
             AND status = 'failed'
             AND response_data ->> 'publish_outcome' = 'uncertain') = 1,
    'W5 the unknown sibling is closed as non-retryable, never republished';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    'W5 the parent rolls up through the closure';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,ready}' FROM public.posts WHERE id = v_post) = 'true',
    'W5 exactly one final notification is readied';

  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'true', 'W6 the notification is claimable';
  v_claim := public.claim_legacy_notification_candidate(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_claim ->> 'claimed') = 'false', 'W6 the notification is delivered once';

  v_sweep := public.sweep_stale_processing_posts(interval '10 seconds');
  ASSERT (v_sweep ->> 'rows_failed') = '0', 'W7 the sweep has nothing left to do';
END $$;

-- W8: a post WITHOUT a durable TikTok attempt keeps today's sweep behaviour.
DO $$
DECLARE
  v_post uuid := '7c000024-0000-4000-8000-000000000024';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_sweep jsonb;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['facebook'], 'processing',
          now() - interval '30 minutes', 'no attempt',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_fb)));

  v_sweep := public.sweep_stale_processing_posts(interval '10 seconds');
  ASSERT (v_sweep ->> 'rows_failed') = '1',
    format('W8 a post without a durable attempt is swept as before (got %s)', v_sweep);
  ASSERT (SELECT error_message FROM public.platform_posts WHERE post_id = v_post)
           = 'Publishing was interrupted before it finished. Safe to retry.',
    'W8 the retryable message is unchanged for a non-TikTok post';
END $$;

-- X1-X7: the recovery answers for ONE verified result row.
DO $$
DECLARE
  v_post uuid := '7c000025-0000-4000-8000-000000000025';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_other_acct uuid := '7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a';
  v_foreign_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_started timestamptz;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
  v_rows integer;
BEGIN
  -- A post of its own, enrolled and recorded exactly as the worker does.
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook'], 'processing',
          now() - interval '20 minutes', 'result verification',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-verified',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;
  v_rows := (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post);

  -- X1: no result at all.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, '00000000-0000-4000-8000-000000000099');
  ASSERT (v_recovery ->> 'reason') = 'result_not_found',
    format('X1 an absent result is refused (got %s)', v_recovery);
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = v_rows,
    'X1 the refusal wrote nothing';

  -- X2: no result named at all.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, NULL);
  ASSERT (v_recovery ->> 'reason') = 'result_required',
    'X2 a missing result is refused';

  -- X3: a result of ANOTHER post.
  v_recovery := public.recover_tiktok_publish_fanout(v_post,
    (SELECT id FROM public.platform_posts WHERE post_id = '7c000012-0000-4000-8000-000000000012' AND platform = 'tiktok'));
  ASSERT (v_recovery ->> 'reason') = 'result_not_found',
    'X3 a result of another post is refused';

  -- X4: a result of ANOTHER owner.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
  VALUES (v_post, v_foreign_acct, 'tiktok', 'pending', 'publish-foreign-owner',
          jsonb_build_object('tiktok_publish_id', 'publish-foreign-owner',
                             'tiktok_attempt', jsonb_build_object('version', 3)));
  -- The synthetic rows of this block are not real attempts: their receipts are
  -- removed so they cannot fence the next case.
  DELETE FROM public.tiktok_publish_attempt_receipts
   WHERE post_id = v_post AND publish_id = 'publish-foreign-owner';
  v_recovery := public.recover_tiktok_publish_fanout(v_post,
    (SELECT id FROM public.platform_posts WHERE post_id = v_post AND platform_post_id = 'publish-foreign-owner'));
  ASSERT (v_recovery ->> 'reason') = 'result_foreign',
    format('X4 a result of another owner is refused (got %s)', v_recovery);

  -- X5: a result of ANOTHER attempt, on a second account of the owner.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
  VALUES (v_post, v_other_acct, 'tiktok', 'pending', 'publish-stale',
          jsonb_build_object('tiktok_publish_id', 'publish-stale',
                             'tiktok_attempt', jsonb_build_object(
                               'version', 3,
                               'attempt_started_at', now() - interval '3 hours')));
  DELETE FROM public.tiktok_publish_attempt_receipts
   WHERE post_id = v_post AND publish_id = 'publish-stale';
  v_recovery := public.recover_tiktok_publish_fanout(v_post,
    (SELECT id FROM public.platform_posts WHERE post_id = v_post AND platform_post_id = 'publish-stale'));
  ASSERT (v_recovery ->> 'reason') = 'result_stale',
    format('X5 a result of another attempt is refused (got %s)', v_recovery);

  -- X6: a result whose account is outside the enrolled scope.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
  VALUES (v_post, v_other_acct, 'tiktok', 'pending', 'publish-out-of-scope',
          jsonb_build_object('tiktok_publish_id', 'publish-out-of-scope',
                             'tiktok_attempt', jsonb_build_object(
                               'version', 3,
                               'attempt_started_at', v_started,
                               'content_hash', (SELECT response_data #>> '{tiktok_attempt,content_hash}'
                                                  FROM public.platform_posts WHERE id = v_row_id))));
  DELETE FROM public.tiktok_publish_attempt_receipts
   WHERE post_id = v_post AND publish_id = 'publish-out-of-scope';
  v_recovery := public.recover_tiktok_publish_fanout(v_post,
    (SELECT id FROM public.platform_posts WHERE post_id = v_post AND platform_post_id = 'publish-out-of-scope'));
  ASSERT (v_recovery ->> 'reason') = 'result_out_of_scope',
    format('X6 a result outside the enrolled scope is refused (got %s)', v_recovery);

  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform = 'facebook') = 0,
    'X1-X6 no refusal terminalised the unknown sibling';

  -- X7: the verified result still recovers.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'recovered') = 'true',
    format('X7 the verified result still recovers (got %s)', v_recovery);
END $$;

-- S1-S6: the intended scope comes from the database.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_post uuid;
  v_started timestamptz;
  v_result jsonb;
BEGIN
  -- The posts of this block are created HERE, after the sweep cases above: a
  -- sweep that ran while they existed would settle them before their own case.
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata) VALUES
    ('7c000020-0000-4000-8000-000000000020', '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok'], 'processing',
     now() - interval '1 minute', 'scope one',
     jsonb_build_object('selected_account_ids', jsonb_build_array(v_fb))),
    ('7c000021-0000-4000-8000-000000000021', '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok'], 'processing',
     now() - interval '1 minute', 'scope two', '{}'::jsonb),
    ('7c000022-0000-4000-8000-000000000022', '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok'], 'processing',
     now() - interval '1 minute', 'scope three',
     jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct))),
    ('7c000023-0000-4000-8000-000000000023', '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok'], 'processing',
     now() - interval '1 minute', 'scope four',
     jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));

  -- S1: the post selects ONLY the Facebook account and no enrolment exists.
  v_post := '7c000020-0000-4000-8000-000000000020';
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-not-selected',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'target_scope_mismatch',
    format('S1 an account the post never selected is refused (got %s)', v_result);
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 0,
    'S1 the refusal wrote nothing';

  -- S2: no selection and no enrolment - the caller is not an authority.
  v_post := '7c000021-0000-4000-8000-000000000021';
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-unverifiable',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_result ->> 'reason') = 'target_scope_unverifiable',
    format('S2 an unverifiable scope is refused (got %s)', v_result);

  -- S3: a selection that holds NULL or a value that is not a uuid.
  v_post := '7c000022-0000-4000-8000-000000000022';
  UPDATE public.posts
     SET metadata = jsonb_build_object('selected_account_ids',
           jsonb_build_array(v_acct::text, jsonb_typeof('null'::jsonb)))
   WHERE id = v_post;
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-invalid-scope',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_result ->> 'reason') = 'target_scope_invalid',
    format('S3 a malformed selection is refused (got %s)', v_result);

  -- S4: the caller names no identity.
  v_post := '7c000023-0000-4000-8000-000000000023';
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_result := public.record_tiktok_publish_attempt(
    v_post, v_acct, v_started, 'publish-no-identity', '{}'::jsonb,
    pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct], NULL);
  ASSERT (v_result ->> 'reason') = 'account_identity_unverified',
    format('S4 a caller that names no identity is refused (got %s)', v_result);

  -- S5: the account carries no TikTok identity.
  UPDATE public.social_accounts SET platform_user_id = '', is_active = true
   WHERE id = '7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a';
  v_result := public.record_tiktok_publish_attempt(
    v_post, '7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a', v_started, 'publish-no-account-identity',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct], 'tt-a');
  ASSERT (v_result ->> 'reason') = 'account_identity_missing',
    format('S5 an account without a TikTok identity is refused (got %s)', v_result);
  UPDATE public.social_accounts SET platform_user_id = 'tt-a-off', is_active = false
   WHERE id = '7a7a7a7a-cccc-4111-8111-7a7a7a7a7a7a';

  -- S6: the legitimate flow still records.
  v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-legitimate',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_result ->> 'recorded') = 'true',
    format('S6 a selected account still records (got %s)', v_result);
END $$;

-- P1-P3: the whole target set is classified before anything is written.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_ig uuid := '7a7a7a7a-bbbb-4111-8111-7a7a7a7a7a7a';
  v_post uuid;
  v_started timestamptz;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
  v_before integer;
  v_candidate_before jsonb;
  v_post_status text;
BEGIN
  -- Two posts with the SAME shape and the OPPOSITE target order: the blocked
  -- destination comes first in one and last in the other.
  FOREACH v_post IN ARRAY ARRAY[
    '7c000030-0000-4000-8000-000000000030'::uuid,
    '7c000031-0000-4000-8000-000000000031'::uuid
  ] LOOP
    INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
    VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook','instagram'], 'processing',
            now() - interval '20 minutes', 'preflight',
            jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb, v_ig)));

    SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
    PERFORM public.enroll_post_notification_recovery(
      v_post, v_started, pg_temp.tiktok_expected_content(v_post),
      CASE WHEN v_post = '7c000030-0000-4000-8000-000000000030'::uuid
           THEN ARRAY[v_fb, v_acct, v_ig] ELSE ARRAY[v_acct, v_ig, v_fb] END,
      ARRAY[]::uuid[]);
    v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-preflight-' || right(v_post::text, 2),
      '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb, v_ig]);
    v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

    -- The Facebook destination holds a PENDING row of ANOTHER attempt, so the
    -- whole recovery must refuse - in both orders, with nothing written.
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, created_at)
    VALUES (v_post, v_fb, 'facebook', 'pending', 'fb-foreign', now() - interval '2 hours');

    v_before := (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post);
    v_candidate_before := (SELECT metadata -> 'legacy_notification_candidate' FROM public.posts WHERE id = v_post);
    v_post_status := (SELECT status FROM public.posts WHERE id = v_post);

    v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
    ASSERT (v_recovery ->> 'recovered') = 'false' AND (v_recovery ->> 'reason') = 'foreign_attempt_pending',
      format('P1 the blocked target set is refused (got %s)', v_recovery);
    ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = v_before,
      'P1 a refusal writes no result row';
    ASSERT (SELECT status FROM public.posts WHERE id = v_post) = v_post_status,
      'P1 a refusal never rolls the parent up';
    ASSERT (SELECT metadata -> 'legacy_notification_candidate' FROM public.posts WHERE id = v_post)
             IS NOT DISTINCT FROM v_candidate_before,
      'P1 a refusal does not touch the notification candidate';
    ASSERT (SELECT count(*) FROM public.partner_webhook_deliveries
             WHERE event_occurrence_id LIKE '%:' || v_row_id::text) = 0,
      'P1 a refusal emits no partner event';
  END LOOP;
END $$;

-- P2: an existing PROVIDER SESSION blocks the whole set, in both orders.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_ig uuid := '7a7a7a7a-bbbb-4111-8111-7a7a7a7a7a7a';
  v_post uuid;
  v_started timestamptz;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
  v_before integer;
BEGIN
  FOREACH v_post IN ARRAY ARRAY[
    '7c000032-0000-4000-8000-000000000032'::uuid,
    '7c000033-0000-4000-8000-000000000033'::uuid
  ] LOOP
    INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
    VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook','instagram'], 'processing',
            now() - interval '20 minutes', 'preflight session',
            jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb, v_ig)));

    SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
    PERFORM public.enroll_post_notification_recovery(
      v_post, v_started, pg_temp.tiktok_expected_content(v_post),
      CASE WHEN v_post = '7c000032-0000-4000-8000-000000000032'::uuid
           THEN ARRAY[v_fb, v_acct, v_ig] ELSE ARRAY[v_acct, v_ig, v_fb] END,
      ARRAY[]::uuid[]);
    v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-session-' || right(v_post::text, 2),
      '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb, v_ig]);
    v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

    INSERT INTO public.youtube_upload_sessions
      (user_id, post_id, social_account_id, media_size, total_bytes, upload_body, upload_settings,
       content_fence, state, attempt_started_at)
    VALUES ('7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', v_post, v_fb, 1024, 1024, '{}'::jsonb, '{}'::jsonb,
            pg_temp.tiktok_expected_content(v_post), 'open', v_started);

    v_before := (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post);

    v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
    ASSERT (v_recovery ->> 'recovered') = 'false' AND (v_recovery ->> 'reason') = 'active_provider_session',
      format('P2 a destination with a provider session blocks the set (got %s)', v_recovery);
    ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = v_before,
      'P2 a refusal writes no result row';
    ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
      'P2 a refusal never rolls the parent up';
  END LOOP;
END $$;

-- P3: the valid case still reconciles exactly once.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_post uuid := '7c000034-0000-4000-8000-000000000034';
  v_started timestamptz;
  v_recorded jsonb;
  v_recovery jsonb;
  v_row_id uuid;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook'], 'processing',
          now() - interval '20 minutes', 'preflight valid',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-preflight-valid',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;

  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'recovered') = 'true',
    format('P3 the valid set is recovered (got %s)', v_recovery);
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform = 'facebook'
             AND status = 'failed' AND response_data ->> 'publish_outcome' = 'uncertain') = 1,
    'P3 the unknown destination is closed exactly once';

  -- A second recovery writes nothing more: the fan-out is already closed and the
  -- pending TikTok row keeps it not ready.
  v_recovery := public.recover_tiktok_publish_fanout(v_post, v_row_id);
  ASSERT (v_recovery ->> 'reason') = 'reclosed',
    format('P3 a second recovery re-closes the frozen scope (got %s)', v_recovery);
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2,
    'P3 the reconciliation wrote each row exactly once';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'P3 the parent waits for the pending row';
END $$;

-- Q1-Q5: the fan-out queue rotates instead of stranding the rows behind it.
-- #741: the sixth attempt must already be terminal before the first claim.
SAVEPOINT tiktok_fanout_rotation;
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_first_post uuid;
  v_post uuid;
  v_started timestamptz;
  v_result jsonb;
  v_attempt jsonb;
  v_status_state jsonb[] := ARRAY[]::jsonb[];
  v_fanout_keys text[] := ARRAY['fanout_next_check_at', 'fanout_last_reason', 'fanout_checks',
                                'fanout_last_check_at', 'fanout_claimed_until', 'fanout_lease_token'];
  v_rows uuid[] := ARRAY[]::uuid[];
  v_claimed uuid[] := ARRAY[]::uuid[];
  v_claim record;
  v_first_token uuid;
  v_due timestamptz := now() + interval '10 minutes';
  v_i integer;
BEGIN
  -- Five early-terminal parents whose fan-out is blocked by a foreign pending
  -- sibling: every recovery refuses them, so without a rotation they would
  -- occupy the head of the queue for ever.
  FOR v_i IN 1..6 LOOP
    v_post := ('7c00004' || v_i || '-0000-4000-8000-00000000004' || v_i)::uuid;
    INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
    VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook'], 'processing',
            now() - interval '1 day' + v_i * interval '1 second', 'rotation ' || v_i,
            jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb)))
    RETURNING processing_started_at INTO v_started;
    v_result := public.enroll_post_notification_recovery(
      v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);
    ASSERT v_result ->> 'enrolled' = 'true', format('Q1 enrol parent %s: %s', v_i, v_result);
    v_result := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-rotation-' || v_i,
      '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
    ASSERT v_result ->> 'recorded' = 'true', format('Q1 record attempt %s: %s', v_i, v_result);
    v_rows := array_append(v_rows, (v_result ->> 'platform_post_id')::uuid);
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, created_at)
    VALUES (v_post, v_fb, 'facebook', 'pending', 'fb-foreign-' || v_i, v_started - interval '1 second');
    v_result := public.settle_tiktok_publish_attempt(
      v_rows[v_i], 'publish-rotation-' || v_i, v_acct, 'success', 'video-' || v_i);
    ASSERT v_result ->> 'settled' = 'true' AND v_result ->> 'status' = 'success'
       AND v_result #>> '{fanout_recovery,reason}' = 'foreign_attempt_pending',
      format('Q1 terminal evidence leaves fan-out open for parent %s: %s', v_i, v_result);
    SELECT response_data -> 'tiktok_attempt' INTO STRICT v_attempt
      FROM public.platform_posts WHERE id = v_rows[v_i];
    v_status_state := array_append(v_status_state, v_attempt - v_fanout_keys);
  END LOOP;

  -- Clear only the sixth blocker before either batch. Its attempt is terminal,
  -- so the pending-only queues cannot pick it up. Its fan-out is still open;
  -- a dedicated queue that never rotates would never reach it.
  DELETE FROM public.platform_posts WHERE post_id = v_post AND social_account_id = v_fb;
  ASSERT (SELECT status = 'processing'
                 AND metadata #>> '{legacy_notification_candidate,fanout_closed}' = 'false'
                 AND metadata #>> '{legacy_notification_candidate,ready}' = 'false'
            FROM public.posts WHERE id = v_post),
    'Q1 the sixth parent is open and not ready before the first claim';

  -- Q1: the claim hands these rows out.
  -- Q2: every refused claim is released with a next clock.
  FOR v_claim IN SELECT * FROM public.claim_tiktok_publish_fanout_work() LOOP
    v_i := array_position(v_rows, v_claim.platform_post_id);
    ASSERT v_i BETWEEN 1 AND 5 AND v_claim.row_status = 'success',
      'Q1 only the five older terminal attempts fill the first batch';
    v_claimed := array_append(v_claimed, v_claim.platform_post_id);
    IF v_i = 1 THEN
      v_first_token := v_claim.lease_token;
      v_first_post := v_claim.post_id;
    END IF;

    v_result := public.recover_tiktok_publish_fanout(v_claim.post_id, v_claim.platform_post_id);
    ASSERT v_result ->> 'recovered' = 'false' AND v_result ->> 'reason' = 'foreign_attempt_pending',
      format('Q2 the foreign pending sibling still refuses attempt %s: %s', v_i, v_result);
    ASSERT public.release_tiktok_publish_fanout_claim(
      v_claim.platform_post_id, v_claim.lease_token, v_due, v_result ->> 'reason'),
      format('Q2 the holder releases attempt %s', v_i);
    SELECT response_data -> 'tiktok_attempt' INTO v_attempt
      FROM public.platform_posts WHERE id = v_claim.platform_post_id;
    ASSERT (v_attempt ->> 'fanout_next_check_at')::timestamptz = v_due
       AND v_attempt ->> 'fanout_last_reason' = 'foreign_attempt_pending'
       AND v_attempt ->> 'fanout_checks' = '1'
       AND v_attempt ->> 'fanout_claimed_until' IS NULL
       AND v_attempt ->> 'fanout_lease_token' IS NULL,
      format('Q2 the hand-back stores the reason and bounded clock for attempt %s', v_i);
    ASSERT v_attempt - v_fanout_keys IS NOT DISTINCT FROM v_status_state[v_i],
      format('Q2 fan-out work does not change polling or event state for attempt %s', v_i);
  END LOOP;
  ASSERT cardinality(v_claimed) = 5 AND v_claimed @> v_rows[1:5],
    format('Q1 all five older attempts were claimed (got %s)', v_claimed);

  -- Q3: a released row is NOT handed out again before its clock.
  -- Q4: a sixth parent, created behind them, is reachable and closes.
  SELECT array_agg(c.platform_post_id) INTO v_claimed
    FROM public.claim_tiktok_publish_fanout_work() c
   WHERE c.platform_post_id = ANY(v_rows);
  ASSERT v_claimed = ARRAY[v_rows[6]],
    format('Q3/Q4 only the sixth fixture is in the next batch (got %s)', v_claimed);

  v_result := public.recover_tiktok_publish_fanout(v_post, v_rows[6]);
  ASSERT v_result ->> 'recovered' = 'true', format('Q4 the sixth fan-out closes: %s', v_result);
  ASSERT (SELECT status = 'completed'
                 AND metadata #>> '{legacy_notification_candidate,fanout_closed}' = 'true'
                 AND metadata #>> '{legacy_notification_candidate,ready}' = 'true'
            FROM public.posts WHERE id = v_post),
    'Q4 closure readies the final notification without the sweep';
  v_result := public.claim_legacy_notification_candidate(v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT v_result ->> 'claimed' = 'true', 'Q4 the final notification is claimable';
  v_result := public.claim_legacy_notification_candidate(v_post, v_started, pg_temp.tiktok_expected_content(v_post));
  ASSERT v_result ->> 'claimed' = 'false', 'Q4 the final notification cannot be claimed twice';
  v_result := public.recover_tiktok_publish_fanout(v_post, v_rows[6]);
  ASSERT v_result ->> 'reason' = 'parent_not_processing', 'Q4 a second recovery cannot close the parent again';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 2
     AND EXISTS (SELECT 1 FROM public.platform_posts WHERE id = v_rows[6]
                  AND status = 'success' AND platform_post_id = 'video-6')
     AND EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = v_post AND social_account_id = v_fb
                  AND status = 'failed' AND platform_post_id IS NULL
                  AND response_data ->> 'publish_outcome' = 'uncertain'
                  AND error_message = 'partner_publish_reconcile_required'),
    'Q4 recovery preserves the TikTok result and writes only the non-retryable unknown sibling';

  -- Q5: a stale release cannot alter the live claim of that row.
  -- now() is fixed in this transaction; advance eligibility for just one row.
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt,fanout_next_check_at}',
                                   to_jsonb(now() - interval '1 day'), true)
   WHERE id = v_rows[1];
  SELECT c.* INTO STRICT v_claim FROM public.claim_tiktok_publish_fanout_work() c
   WHERE c.platform_post_id = v_rows[1];
  ASSERT v_claim.fanout_checks = 1 AND v_claim.lease_token IS DISTINCT FROM v_first_token,
    'Q5 deferred work is eligible again once its next clock is due, with a new lease';
  ASSERT NOT public.release_tiktok_publish_fanout_claim(v_rows[1], v_first_token, v_due, 'stale'),
    'Q5 a release without the live token changes nothing';
  ASSERT (SELECT response_data #>> '{tiktok_attempt,fanout_lease_token}'
            FROM public.platform_posts WHERE id = v_rows[1]) = v_claim.lease_token::text,
    'Q5 the live claim is untouched';
  DELETE FROM public.platform_posts WHERE post_id = v_first_post AND social_account_id = v_fb;
  v_result := public.recover_tiktok_publish_fanout(v_first_post, v_rows[1]);
  ASSERT v_result ->> 'recovered' = 'true', format('Q5 the deferred row recovers after clearing its blocker: %s', v_result);
END $$;
ROLLBACK TO SAVEPOINT tiktok_fanout_rotation;
RELEASE SAVEPOINT tiktok_fanout_rotation;

-- Y1: the replay bounds its page to the events it can act on. This is the
-- query the client sends, run against the real table.
DO $$
DECLARE
  v_found integer;
BEGIN
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  SELECT 'post.publish.inbox_delivered', 'tt-a', 'publish-page', 1000 + i
    FROM generate_series(1, 60) i;
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  VALUES ('post.publish.complete', 'tt-a', 'publish-page', 5000);

  SELECT count(*) INTO v_found
    FROM (
      SELECT id, event
        FROM public.tiktok_webhook_events
       WHERE publish_id = 'publish-page'
         AND applied_at IS NULL
         AND event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
       ORDER BY create_time
       LIMIT 50
    ) page;

  ASSERT v_found = 1,
    format('Y1 the terminal event is inside the bounded page (got %s)', v_found);

  -- Without the filter the same page would be filled with events this module
  -- ignores, and the terminal one would be behind them.
  ASSERT (SELECT count(*) FROM (
            SELECT id FROM public.tiktok_webhook_events
             WHERE publish_id = 'publish-page' AND applied_at IS NULL
             ORDER BY create_time LIMIT 50
          ) unfiltered) = 50,
    'Y1 the unfiltered page is filled with ignored events';
END $$;

-- K1-K9: the limited attempt receipt, its lifetime and its gates.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_fb uuid := '7a7a7a7a-dddd-4111-8111-7a7a7a7a7a7a';
  v_post uuid := '7c000060-0000-4000-8000-000000000060';
  v_other uuid := '7a7a7a7a-eeee-4111-8111-7a7a7a7a7a7a';
  v_started timestamptz;
  v_recorded jsonb;
  v_row_id uuid;
  v_receipt public.tiktok_publish_attempt_receipts%ROWTYPE;
  v_reason text;
  v_state text;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', ARRAY['tiktok','facebook'], 'processing',
          now() - interval '10 minutes', 'receipt',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);

  -- K1: the receipt is written WITH the attempt row, in the same transaction.
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-receipt',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  v_row_id := (v_recorded ->> 'platform_post_id')::uuid;
  SELECT * INTO v_receipt FROM public.tiktok_publish_attempt_receipts
   WHERE post_id = v_post AND publish_id = 'publish-receipt';
  ASSERT v_receipt.post_id IS NOT NULL, 'K1 the receipt is written with the attempt row';
  ASSERT v_receipt.outcome = 'pending', 'K1 a fresh receipt is pending';
  ASSERT v_receipt.attempt_started_at = v_started, 'K1 the receipt carries the attempt identity';

  -- K2: strict minimality, the digest and the privileges.
  ASSERT (SELECT array_agg(column_name::text ORDER BY column_name)
            FROM information_schema.columns
           WHERE table_name = 'tiktok_publish_attempt_receipts')
         = ARRAY['account_fingerprint', 'attempt_started_at', 'outcome', 'post_id', 'publish_id']::text[],
    'K2 the receipt holds exactly the approved columns';
  ASSERT (SELECT array_agg(a.attname::text ORDER BY a.attname)
            FROM pg_index i
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
           WHERE i.indrelid = 'public.tiktok_publish_attempt_receipts'::regclass AND i.indisprimary)
         = ARRAY['post_id', 'publish_id']::text[],
    'K2 the key is the post and the publish id';
  ASSERT v_receipt.account_fingerprint
           = encode(sha256(convert_to('tt-a' || '|' || v_post::text, 'UTF8')), 'hex'),
    'K2 the fingerprint is the post-scoped SHA-256 of the frozen identity';
  ASSERT length(v_receipt.account_fingerprint) = 64
     AND v_receipt.account_fingerprint NOT LIKE '%tt-a%',
    'K2 the raw identity is not recoverable from the fingerprint';
  ASSERT NOT has_table_privilege('anon', 'public.tiktok_publish_attempt_receipts', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.tiktok_publish_attempt_receipts', 'SELECT')
     AND has_table_privilege('service_role', 'public.tiktok_publish_attempt_receipts', 'SELECT'),
    'K2 the receipt is service-role only';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname = 'tiktok_publish_attempt_receipts'),
    'K2 the receipt has RLS on';
  ASSERT (SELECT count(*) FROM pg_policies WHERE tablename = 'tiktok_publish_attempt_receipts') = 0,
    'K2 the receipt has no browser policy at all';

  -- K3: the receipt gates ONE identity. Neither a sibling platform nor another
  -- TikTok identity of the same post is its business.
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_other, '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a', 'tiktok', 'tt-somebody-else', 'tt_other', 'tok-other', true);

  ASSERT public.tiktok_attempt_receipt_blocks(v_post, 'tt-a'),
    'K3 the identity the receipt was taken for is blocked';
  ASSERT NOT public.tiktok_attempt_receipt_blocks(v_post, 'fb-a'),
    'K3 a sibling platform is never blocked by the receipt';
  ASSERT NOT public.tiktok_attempt_receipt_blocks(v_post, 'tt-somebody-else'),
    'K3 another TikTok identity is never blocked by the receipt';

  v_reason := public.post_retry_block_reason(v_post, v_fb);
  ASSERT v_reason IS NULL,
    format('K3 the Facebook sibling keeps its own answer (got %s)', v_reason);
  v_reason := public.post_retry_block_reason(v_post, v_other);
  ASSERT v_reason IS NULL,
    format('K3 another TikTok identity keeps its own answer (got %s)', v_reason);

  -- K4: a second row for the same post and publish id is an ERROR, never a
  -- silent no-op that would let a second dispatch through.
  v_state := NULL;
  BEGIN
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
    VALUES (v_post, v_acct, 'tiktok', 'pending', 'publish-receipt',
            jsonb_build_object('tiktok_publish_id', 'publish-receipt',
                               'tiktok_attempt', jsonb_build_object(
                                 'version', 3,
                                 'attempt_started_at', v_started,
                                 'account_platform_user_id', 'tt-somebody-else')));
  EXCEPTION WHEN unique_violation THEN
    v_state := 'unique_violation';
  END;
  ASSERT v_state = 'unique_violation',
    format('K4 a second row for one publish id fails (got %s)', v_state);

  -- K5: the structural fence refuses a second attempt for the protected identity.
  v_state := NULL;
  BEGIN
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, platform_post_id, response_data)
    VALUES (v_post, v_acct, 'tiktok', 'pending', 'publish-receipt-2',
            jsonb_build_object('tiktok_publish_id', 'publish-receipt-2',
                               'tiktok_attempt', jsonb_build_object(
                                 'version', 3,
                                 'attempt_started_at', v_started,
                                 'account_platform_user_id', 'tt-a')));
  EXCEPTION WHEN serialization_failure THEN
    v_state := 'serialization_failure';
  END;
  ASSERT v_state = 'serialization_failure',
    format('K5 the fence refuses a second attempt for the protected identity (got %s)', v_state);
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform_post_id = 'publish-receipt-2') = 0,
    'K5 the refused attempt wrote no row';

  -- K6: the settlement moves the receipt with the row, and the winner is monotonic.
  PERFORM public.settle_tiktok_publish_attempt(v_row_id, 'publish-receipt', v_acct, 'success', 'video-receipt');
  ASSERT (SELECT outcome FROM public.tiktok_publish_attempt_receipts
           WHERE post_id = v_post AND publish_id = 'publish-receipt') = 'success',
    'K6 a settled attempt moves its receipt to success';

  UPDATE public.platform_posts SET status = 'failed', error_message = 'a generic write'
   WHERE id = v_row_id;
  ASSERT (SELECT outcome FROM public.tiktok_publish_attempt_receipts
           WHERE post_id = v_post AND publish_id = 'publish-receipt') = 'success',
    'K6 a generic write never changes a terminal receipt';

  -- K7: the account is deleted, and the receipt survives it.
  DELETE FROM public.social_accounts WHERE id = v_acct;
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE id = v_row_id) = 0,
    'K7 the result row goes with the account';
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts
           WHERE post_id = v_post AND publish_id = 'publish-receipt') = 1,
    'K7 the receipt outlives the account';

  -- K8: a reconnect with the SAME identity is still refused.
  UPDATE public.social_accounts SET platform_user_id = 'tt-a' WHERE id = v_other;
  v_reason := public.post_retry_block_reason(v_post, v_other);
  ASSERT v_reason = 'publish_outcome_protected',
    format('K8 a reconnect with the same identity is still refused (got %s)', v_reason);

  -- The reconnect is undone so the later blocks may re-create the fixture account.
  UPDATE public.social_accounts SET platform_user_id = 'tt-somebody-else' WHERE id = v_other;

  -- K9: and the receipt is still the reason, not a blanket block.
  ASSERT NOT public.tiktok_attempt_receipt_blocks(v_post, 'fb-a'),
    'K9 the receipt never blocks the sibling platform';
  ASSERT NOT public.tiktok_attempt_receipt_blocks(v_post, 'tt-somebody-else'),
    'K9 the receipt never blocks another TikTok identity';
END $$;

-- K10: the receipt dies with the post, and with the account through the post.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_post uuid := '7c000061-0000-4000-8000-000000000061';
  v_started timestamptz;
  v_recorded jsonb;
  v_user uuid := '7a7a7a7a-1111-4111-8111-7a7a7a7a7a7a';
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, v_user, 'tiktok', 'tt-a', 'tt_a', 'tok-a', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '10 minutes', 'purge',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-purge',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post) = 1,
    'K10 the receipt exists';

  DELETE FROM public.posts WHERE id = v_post;
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post) = 0,
    'K10 the receipt dies with the post';

  -- The account removal purges it through the post.
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '10 minutes', 'purge two',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-purge-2',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post) = 1,
    'K10 the second receipt exists';

  DELETE FROM auth.users WHERE id = v_user;
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts WHERE post_id = v_post) = 0,
    'K10 the account removal purges the receipt with the post';
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts) = 0,
    'K10 no receipt is left behind';
END $$;

-- K11: a review attempt carries its receipt too.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_post uuid := '7c000062-0000-4000-8000-000000000062';
  v_draft uuid := '7e000009-0000-4000-8000-000000000009';
  v_submission uuid := '7f000009-0000-4000-8000-000000000009';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_started timestamptz;
  v_result jsonb;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'review receipt',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  INSERT INTO public.tiktok_review_drafts (id, user_id, social_account_id, state, caption)
  VALUES (v_draft, v_user, v_acct, 'submitted', 'review receipt');
  INSERT INTO public.tiktok_review_submissions
    (id, draft_id, user_id, social_account_id, revision, request_id, post_id, mode, time_zone,
      snapshot, consented_at, dispatch_state)
  VALUES (v_submission, v_draft, v_user, v_acct, 1,
          '7f100009-0000-4000-8000-000000000009', v_post, 'now', 'UTC',
          jsonb_build_object('caption', 'review receipt'), now(), 'publishing');

  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_result := pg_temp.tiktok_review_record(v_submission, v_post, v_acct, v_started, 'publish-review-receipt',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post));
  ASSERT (v_result ->> 'recorded') = 'true',
    format('K11 the review attempt is recorded (got %s)', v_result);
  ASSERT (SELECT count(*) FROM public.tiktok_publish_attempt_receipts
           WHERE post_id = v_post AND publish_id = 'publish-review-receipt') = 1,
    'K11 a review attempt carries its receipt';
END $$;

-- K12: a late confirmed result closes the parent it would otherwise strand,
-- and an unknown sibling is marked non-retryable after the full preflight.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_fb uuid := '7b7b7b7b-dddd-4111-8111-7b7b7b7b7b7b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000065-0000-4000-8000-000000000065';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
  v_sweep jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_fb, v_user, 'facebook', 'fb-b', 'fb_b', 'tok-b-fb', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok','facebook'], 'processing', now() - interval '60 minutes', 'close me',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct, v_fb)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct, v_fb], ARRAY[]::uuid[]);

  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-close',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct, v_fb]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K12 the attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id = v_acct;
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 0,
    'K12 the result row went with the account';
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'K12 the parent is still processing before the evidence';

  v_settled := public.settle_tiktok_attempt_receipt(v_post, 'publish-close', 'tt-b', 'success');
  ASSERT (v_settled ->> 'settled') = 'true',
    format('K12 the receipt is settled (got %s)', v_settled);
  ASSERT (v_settled #>> '{parent,closed}') = 'true',
    format('K12 the parent is closed from the receipt (got %s)', v_settled);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'completed',
    format('K12 a receipt that proves publication closes the parent as completed (got %s)',
           (SELECT status FROM public.posts WHERE id = v_post));
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND social_account_id = v_fb
             AND response_data ->> 'publish_outcome' = 'uncertain') = 1,
    'K12 the unknown sibling is closed with the non-retryable ambiguous marker';
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND coalesce(error_message, '') LIKE '%Safe to retry%') = 0,
    'K12 no destination of an unknown outcome is offered a retry';
  ASSERT (SELECT metadata #>> '{legacy_notification_candidate,ready}' FROM public.posts WHERE id = v_post) = 'true',
    'K12 the notification candidate is readied exactly once';

  v_sweep := public.sweep_stale_processing_posts(interval '10 seconds');
  ASSERT (SELECT count(*) FROM public.platform_posts
           WHERE post_id = v_post AND coalesce(error_message, '') LIKE '%Safe to retry%') = 0,
    'K12 the sweep writes no retry offer for the closed post';
END $$;

-- K13: an EDITED parent is never closed by the evidence of the old content.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-cccc-4111-8111-7b7b7b7b7b7b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000066-0000-4000-8000-000000000066';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, v_user, 'tiktok', 'tt-b-edit', 'tt_b_edit', 'tok-b-edit', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'before the edit',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct], ARRAY[]::uuid[]);

  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-edited',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K13 the attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id = v_acct;
  UPDATE public.posts SET caption = 'edited after the account was deleted' WHERE id = v_post;

  v_settled := public.settle_tiktok_attempt_receipt(v_post, 'publish-edited', 'tt-b-edit', 'success');
  ASSERT (v_settled ->> 'settled') = 'true',
    format('K13 the receipt is still settled (got %s)', v_settled);
  ASSERT (v_settled #>> '{parent,reason}') = 'content_changed',
    format('K13 an edited parent is refused (got %s)', v_settled);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'K13 an edited parent is never completed by old evidence';
END $$;

-- K14: a superseded attempt's receipt neither closes nor stalls the new parent.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-eeee-4111-8111-7b7b7b7b7b7b';
  v_fb uuid := '7b7b7b7b-dddd-4111-8111-7b7b7b7b7b7b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000067-0000-4000-8000-000000000067';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
  v_sweep jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, v_user, 'tiktok', 'tt-b-old', 'tt_b_old', 'tok-b-old', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'superseded',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct], ARRAY[]::uuid[]);

  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-old',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K14 the old attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id = v_acct;

  -- The attempt is superseded by a fresh one with a Facebook-only scope.
  UPDATE public.posts
     SET processing_started_at = now() - interval '30 minutes',
         platforms = ARRAY['facebook'],
         metadata = jsonb_set(metadata, '{selected_account_ids}', jsonb_build_array(v_fb), true)
   WHERE id = v_post;

  v_settled := public.settle_tiktok_attempt_receipt(v_post, 'publish-old', 'tt-b-old', 'success');
  ASSERT (v_settled #>> '{parent,reason}') = 'receipt_not_current_attempt',
    format('K14 an old receipt never closes the new attempt (got %s)', v_settled);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'K14 the new parent is untouched by the old receipt';

  v_sweep := public.sweep_stale_processing_posts(interval '10 seconds');
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) <> 'processing',
    'K14 an unrelated attempt''s receipt never stalls the new parent';
END $$;

-- K15: the saved events of a disconnected attempt are claimable without a row.
DO $$
DECLARE
  v_claimed text[];
BEGIN
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  VALUES ('post.publish.complete', 'tt-b', 'publish-close', 1763251200)
  ON CONFLICT (event, publish_id, create_time) DO NOTHING;

  SELECT array_agg(publish_id ORDER BY publish_id) INTO v_claimed
    FROM public.claim_tiktok_publish_receipt_events(5);

  ASSERT v_claimed IS NOT NULL AND 'publish-close' = ANY(v_claimed),
    format('K15 the saved event of a receipt-only attempt is claimable (got %s)', v_claimed);
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.claim_tiktok_publish_receipt_events(5) c
     WHERE EXISTS (
       SELECT 1 FROM public.platform_posts pp
        WHERE pp.platform = 'tiktok' AND pp.response_data ->> 'tiktok_publish_id' = c.publish_id
     )
  ), 'K15 a publish id that still has a live row is never claimed here';
END $$;

-- K16: a PENDING receipt of a disconnected account still refuses the identity it
-- was taken for - and only that identity.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-ffff-4111-8111-7b7b7b7b7b7b';
  v_other uuid := '7b7b7b7b-9999-4111-8111-7b7b7b7b7b7b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000068-0000-4000-8000-000000000068';
  v_started timestamptz;
  v_recorded jsonb;
  v_reason text;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, v_user, 'tiktok', 'tt-b-pending', 'tt_b_pending', 'tok-b-pending', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '20 minutes', 'pending receipt',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-pending',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K16 the attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id = v_acct;
  ASSERT (SELECT outcome FROM public.tiktok_publish_attempt_receipts
           WHERE post_id = v_post AND publish_id = 'publish-pending') = 'pending',
    'K16 the receipt of a disconnected account is still pending';

  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_other, v_user, 'tiktok', 'tt-b-pending', 'tt_b_pending', 'tok-b-pending-2', true);
  v_reason := public.post_retry_block_reason(v_post, v_other);
  ASSERT v_reason = 'publish_outcome_protected',
    format('K16 a pending receipt still refuses the identity it was taken for (got %s)', v_reason);

  UPDATE public.social_accounts SET platform_user_id = 'tt-b-unrelated' WHERE id = v_other;
  v_reason := public.post_retry_block_reason(v_post, v_other);
  ASSERT v_reason IS NULL,
    format('K16 an unrelated identity is never refused (got %s)', v_reason);
END $$;

-- K17: a cancelled parent is never revived by late evidence.
DO $$
DECLARE
  v_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000069-0000-4000-8000-000000000069';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_acct, v_user, 'tiktok', 'tt-b', 'tt_b', 'tok-b', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'cancelled parent',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_acct)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_acct], ARRAY[]::uuid[]);

  v_recorded := pg_temp.tiktok_record(v_post, v_acct, v_started, 'publish-cancelled',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_acct]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K17 the attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id = v_acct;
  UPDATE public.posts SET status = 'pending' WHERE id = v_post;

  v_settled := public.settle_tiktok_attempt_receipt(v_post, 'publish-cancelled', 'tt-b', 'success');
  ASSERT (v_settled ->> 'settled') = 'true',
    format('K17 the receipt is settled (got %s)', v_settled);
  ASSERT (v_settled #>> '{parent,reason}') = 'parent_not_processing',
    format('K17 a cancelled parent is refused (got %s)', v_settled);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'pending',
    'K17 a cancelled parent is never revived';
END $$;

-- K18: a receipt whose destination cannot be identified is refused, never guessed.
DO $$
DECLARE
  v_a uuid := '7b7b7b7b-1111-4111-8111-7b7b7b7b7b1b';
  v_b uuid := '7b7b7b7b-1111-4111-8111-7b7b7b7b7b2b';
  v_user uuid := '7b7b7b7b-2222-4222-8222-7b7b7b7b7b7b';
  v_post uuid := '7c000070-0000-4000-8000-000000000070';
  v_started timestamptz;
  v_recorded jsonb;
  v_settled jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_a, v_user, 'tiktok', 'tt-b-one', 'tt_b_one', 'tok-b-one', true),
         (v_b, v_user, 'tiktok', 'tt-b-two', 'tt_b_two', 'tok-b-two', true)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_post, v_user, ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'two destinations',
          jsonb_build_object('selected_account_ids', jsonb_build_array(v_a, v_b)));
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;
  PERFORM public.enroll_post_notification_recovery(
    v_post, v_started, pg_temp.tiktok_expected_content(v_post), ARRAY[v_a, v_b], ARRAY[]::uuid[]);

  v_recorded := pg_temp.tiktok_record(v_post, v_a, v_started, 'publish-ambiguous',
    '{}'::jsonb, pg_temp.tiktok_expected_content(v_post), NULL, ARRAY[v_a, v_b]);
  ASSERT (v_recorded ->> 'recorded') = 'true',
    format('K18 the attempt is recorded (got %s)', v_recorded);

  DELETE FROM public.social_accounts WHERE id IN (v_a, v_b);

  v_settled := public.settle_tiktok_attempt_receipt(v_post, 'publish-ambiguous', 'tt-b-one', 'success');
  ASSERT (v_settled ->> 'settled') = 'true',
    format('K18 the receipt is settled (got %s)', v_settled);
  ASSERT (v_settled #>> '{parent,reason}') = 'receipt_destination_ambiguous',
    format('K18 an unidentifiable destination is refused (got %s)', v_settled);
  ASSERT (SELECT status FROM public.posts WHERE id = v_post) = 'processing',
    'K18 no outcome is invented for a sibling';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 0,
    'K18 no phantom sibling outcome is written';
END $$;

-- G1-G4: the grant surface and the function shape.
DO $$
DECLARE
  v_signature text[] := ARRAY[
    'public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)',
    'public.record_tiktok_review_publish_attempt(uuid, uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)',
    'public.claim_tiktok_publish_checks(integer, interval)',
    'public.claim_tiktok_publish_event_work(integer, interval)',
    'public.claim_tiktok_publish_fanout_work(integer, interval)',
    'public.release_tiktok_publish_fanout_claim(uuid, uuid, timestamptz, text)',
    'public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text, boolean)',
    'public.reschedule_tiktok_publish_event_check(uuid, uuid, timestamptz, text)',
    'public.stop_tiktok_publish_polling(uuid, uuid, text)',
    'public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb, uuid)',
    'public.settle_tiktok_orphan_publish(uuid, uuid, uuid, text, text, text, text, text)',
    'public.recover_tiktok_publish_fanout(uuid, uuid)',
    'public.reserve_tiktok_status_query(uuid, integer)',
    'public.tiktok_publish_attempt_quiet_after()',
    'public.tiktok_publish_canonical_content(public.posts)',
    'public.tiktok_attempt_receipt_blocks(uuid, text)',
    'public.settle_tiktok_attempt_receipt(uuid, text, text, text)',
    'public.close_tiktok_attempt_receipt_parent(uuid, text)',
    'public.claim_tiktok_publish_receipt_events(integer)'
  ];
  v_sig text;
  v_bad text[] := ARRAY[]::text[];
BEGIN
  FOREACH v_sig IN ARRAY v_signature LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      v_bad := array_append(v_bad, v_sig);
    END IF;
    ASSERT has_function_privilege('service_role', v_sig, 'EXECUTE'),
      format('G1 service_role may execute %s', v_sig);
  END LOOP;
  ASSERT cardinality(v_bad) = 0,
    format('G2 no browser role may execute the new functions (got %s)', v_bad);

  ASSERT NOT has_table_privilege('anon', 'public.tiktok_status_query_budget', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.tiktok_status_query_budget', 'SELECT')
     AND has_table_privilege('service_role', 'public.tiktok_status_query_budget', 'SELECT'),
    'G3 the budget table is service-role only';

  ASSERT (SELECT bool_and(prosecdef AND 'search_path=public, pg_temp' = ANY (proconfig))
            FROM pg_proc
           WHERE oid IN (
             'public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)'::regprocedure,
             'public.record_tiktok_review_publish_attempt(uuid, uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)'::regprocedure,
             'public.claim_tiktok_publish_checks(integer, interval)'::regprocedure,
             'public.claim_tiktok_publish_event_work(integer, interval)'::regprocedure,
             'public.claim_tiktok_publish_fanout_work(integer, interval)'::regprocedure,
             'public.release_tiktok_publish_fanout_claim(uuid, uuid, timestamptz, text)'::regprocedure,
             'public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text, boolean)'::regprocedure,
             'public.reschedule_tiktok_publish_event_check(uuid, uuid, timestamptz, text)'::regprocedure,
             'public.stop_tiktok_publish_polling(uuid, uuid, text)'::regprocedure,
             'public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb, uuid)'::regprocedure,
             'public.settle_tiktok_orphan_publish(uuid, uuid, uuid, text, text, text, text, text)'::regprocedure,
             'public.recover_tiktok_publish_fanout(uuid, uuid)'::regprocedure,
             'public.reserve_tiktok_status_query(uuid, integer)'::regprocedure,
              'public.tiktok_attempt_receipt_blocks(uuid, text)'::regprocedure,
              'public.settle_tiktok_attempt_receipt(uuid, text, text, text)'::regprocedure,
              'public.close_tiktok_attempt_receipt_parent(uuid, text)'::regprocedure,
              'public.claim_tiktok_publish_receipt_events(integer)'::regprocedure)),
    'G4 every function is SECURITY DEFINER with a pinned search_path';

  -- The quiet-after constant is a plain immutable function, exactly like its
  -- YouTube sibling: it reads nothing, so it needs no definer rights.
  ASSERT (SELECT NOT prosecdef AND 'search_path=public, pg_temp' = ANY (proconfig)
            FROM pg_proc
           WHERE oid = 'public.tiktok_publish_attempt_quiet_after()'::regprocedure),
    'G4 the quiet-after constant is not SECURITY DEFINER and pins its search_path';

  -- The canonical content is a pure projection of the row it is handed, so it
  -- needs no definer rights either.
  ASSERT (SELECT NOT prosecdef AND 'search_path=public, pg_temp' = ANY (proconfig)
            FROM pg_proc
           WHERE oid = 'public.tiktok_publish_canonical_content(public.posts)'::regprocedure),
    'G4 the canonical content is not SECURITY DEFINER and pins its search_path';

  -- The fingerprint is a pure digest of what it is handed, so it needs no
  -- definer rights either.
  ASSERT (SELECT NOT prosecdef AND 'search_path=public, pg_temp' = ANY (proconfig)
            FROM pg_proc
           WHERE oid = 'public.tiktok_attempt_account_fingerprint(text, uuid)'::regprocedure),
    'G4 the fingerprint is not SECURITY DEFINER and pins its search_path';

END $$;

ROLLBACK;

\echo '=== tiktok_publish_attempts: ALL CHECKS PASSED ==='