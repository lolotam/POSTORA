-- supabase/tests/tiktok_publish_attempts.sql
-- TikTok durable publish attempts (migration 20261216120000). One transaction,
-- synthetic fixtures, labelled ASSERTs, expected refusals in nested
-- BEGIN/EXCEPTION blocks, ROLLBACK, sentinel last. Assumes the migration is
-- already applied. No secrets and no real accounts.
--
-- Covers the binding decisions of docs/superpowers/plans/
-- 2026-12-16-tiktok-false-failure-durable-publish-id.md §12:
--   D1  the attempt fence, the idempotent replay, and the destinations that
--       forbid a re-upload (R1-R9);
--   D2  the horizon stops polling and keeps the row pending (H1-H5);
--   D3  the guarded review orphan (O1-O3);
--   D5  one exact target, the stored winner, late enrichment (T1-T6);
--   D6  the claim, the lease and the shared status budget (C1-C8, B1-B4);
--   D7  late evidence settles an old target without reviving its parent (T4-T5);
--   grants and the function surface (G1-G4).
-- The two-session concurrency rehearsal is the separate fixture
-- tiktok_publish_attempts_race_fixture.sql; a single-session pass does not
-- prove concurrency.
BEGIN;

-- ---------------------------------------------------------------------------
-- Fixtures: two owners, TikTok accounts for each, one non-TikTok account.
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
    ('7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b', u_b, 'tiktok', 'tt-b', 'tt_b', 'tok-b', true);

  -- One processing post per case, each with its own attempt clock.
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption) VALUES
    ('7c000001-0000-4000-8000-000000000001', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt one'),
    ('7c000002-0000-4000-8000-000000000002', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt two'),
    ('7c000003-0000-4000-8000-000000000003', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt three'),
    ('7c000004-0000-4000-8000-000000000004', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt four'),
    ('7c000005-0000-4000-8000-000000000005', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt five'),
    ('7c000006-0000-4000-8000-000000000006', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt six'),
    ('7c000007-0000-4000-8000-000000000007', u_a, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'attempt seven'),
    ('7c000008-0000-4000-8000-000000000008', u_b, ARRAY['tiktok'], 'processing', now() - interval '1 minute', 'foreign');
END $$;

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

  v_result := public.record_tiktok_publish_attempt(
    v_post, v_acct, v_started, 'publish-one',
    jsonb_build_object('account_username', 'tt_a', 'deferred', jsonb_build_object('next_check_at', now()))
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
  v_foreign_post uuid := '7c000008-0000-4000-8000-000000000008';
  v_started timestamptz;
  v_refused boolean;
  v_result jsonb;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post;

  v_refused := false;
  BEGIN
    PERFORM public.record_tiktok_publish_attempt(v_post, v_foreign_acct, v_started, 'publish-x');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a foreign account is refused';

  v_refused := false;
  BEGIN
    PERFORM public.record_tiktok_publish_attempt(v_post, v_ig_acct, v_started, 'publish-x');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a non-TikTok account is refused';

  v_refused := false;
  BEGIN
    PERFORM public.record_tiktok_publish_attempt(v_foreign_post, v_acct, v_started, 'publish-x');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'R4 a foreign post is refused';

  v_refused := false;
  BEGIN
    PERFORM public.record_tiktok_publish_attempt(v_post, v_acct, v_started, '');
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'R5 an empty publish id is refused';

  v_refused := false;
  BEGIN
    PERFORM public.record_tiktok_publish_attempt(v_post, v_acct, v_started, repeat('p', 257));
  EXCEPTION WHEN invalid_parameter_value THEN v_refused := true; END;
  ASSERT v_refused, 'R5 an over-long publish id is refused';

  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R4-R5 every refusal wrote nothing';

  -- The attempt fence: a changed claim refuses, and a replay under a changed
  -- claim grants no second dispatch.
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started - interval '5 minutes', 'publish-one');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_changed',
    'R6 a changed attempt refuses even the replay of its own publish id';

  UPDATE public.posts SET status = 'pending' WHERE id = v_post;
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-two');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_changed',
    'R6 a parent that left processing refuses the registration';
  UPDATE public.posts SET status = 'processing' WHERE id = v_post;

  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R6 the fence wrote nothing';
END $$;

-- R7-R9: the replay and the destinations that forbid a re-upload.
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

  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-one');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'replay'
         AND (v_result ->> 'platform_post_id')::uuid = v_first,
    'R7 a lost acknowledgement replays onto the same row';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R7 the replay wrote no second row';

  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-other');
  ASSERT (v_result ->> 'recorded') = 'false' AND (v_result ->> 'reason') = 'attempt_open',
    'R8 a pending destination forbids a second attempt';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post) = 1,
    'R8 the refused attempt wrote nothing';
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

  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-dup');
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

  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-protected');
  ASSERT (v_result ->> 'reason') = 'outcome_protected',
    'R9 an uncertain destination forbids a re-upload';
END $$;

-- C1-C8: the claim hands out only due, unleased attempt rows of the right owner.
DO $$
DECLARE
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_post_open uuid := '7c000004-0000-4000-8000-000000000004';
  v_post_legacy uuid := '7c000005-0000-4000-8000-000000000005';
  v_post_deferred uuid := '7c000006-0000-4000-8000-000000000006';
  v_post_stopped uuid := '7c000007-0000-4000-8000-000000000007';
  v_started timestamptz;
  v_result jsonb;
  v_claimed uuid[];
  v_token uuid;
BEGIN
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_open;
  v_result := public.record_tiktok_publish_attempt(v_post_open, v_acct, v_started, 'publish-open');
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
  v_result := public.record_tiktok_publish_attempt(v_post_deferred, v_acct, v_started, 'publish-deferred');
  UPDATE public.platform_posts
     SET response_data = jsonb_set(
           jsonb_set(response_data, '{tiktok_attempt,next_check_at}', to_jsonb(now() - interval '1 minute'), true),
           '{deferred}', jsonb_build_object('next_check_at', now() - interval '1 minute'), true)
   WHERE id = (v_result ->> 'platform_post_id')::uuid;

  -- A stopped row: never claimed again.
  SELECT processing_started_at INTO v_started FROM public.posts WHERE id = v_post_stopped;
  v_result := public.record_tiktok_publish_attempt(v_post_stopped, v_acct, v_started, 'publish-stopped');
  UPDATE public.platform_posts
     SET response_data = jsonb_set(response_data, '{tiktok_attempt}', (response_data -> 'tiktok_attempt')
         || jsonb_build_object('next_check_at', now() - interval '1 minute', 'polling_stopped_at', now()), true)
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
  ASSERT NOT public.reschedule_tiktok_publish_check(
    (SELECT id FROM public.platform_posts WHERE post_id = v_post_open),
    gen_random_uuid(), now() + interval '5 minutes', 'pending'),
    'C4 a stale lease token writes nothing';
  ASSERT public.reschedule_tiktok_publish_check(
    (SELECT id FROM public.platform_posts WHERE post_id = v_post_open),
    v_token, now() + interval '5 minutes', 'pending'),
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

  -- C5: the clamp.
  ASSERT public.reschedule_tiktok_publish_check(
    (SELECT id FROM public.platform_posts WHERE post_id = v_post_open),
    (SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid
       FROM public.platform_posts WHERE post_id = v_post_open), now() + interval '3 hours', 'pending')
    IS FALSE,
    'C5 a hand-back without the live lease writes nothing';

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
  ASSERT (SELECT count(*)
            FROM public.claim_deferred_publishes(10) c
            JOIN public.platform_posts pp ON pp.id = c.platform_post_id
           WHERE pp.post_id IN (v_post_open, v_post_legacy, v_post_stopped)) = 0,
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
END $$;

-- B1-B4: the shared status-query budget.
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
           'last_observation', 'pending'), true)
   WHERE id = v_row_id;

  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_row_id;
  ASSERT v_token IS NULL, 'H1 the stopped row carries no lease';

  -- Claim it, then stop it under that lease.
  PERFORM public.claim_tiktok_publish_checks(10);
  SELECT (response_data #>> '{tiktok_attempt,lease_token}')::uuid INTO v_token
    FROM public.platform_posts WHERE id = v_row_id;

  ASSERT NOT public.stop_tiktok_publish_polling(v_row_id, gen_random_uuid(), 'pending'),
    'H2 a stale lease cannot stop polling';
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

-- T1-T3: one exact target, the stored winner, late enrichment.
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
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-settle',
                                                   jsonb_build_object('account_username', 'tt_a'));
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

-- T4-T5: late evidence settles an old target without reviving its parent.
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
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-late');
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
  v_result := public.record_tiktok_publish_attempt(v_post, v_acct, v_started, 'publish-edited');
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

-- T6: a legacy row keeps today's settlement.
DO $$
DECLARE
  v_post uuid := '7c000008-0000-4000-8000-000000000008';
  v_acct uuid := '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b';
  v_row_id uuid;
  v_result jsonb;
BEGIN
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data)
  VALUES (v_post, v_acct, 'tiktok', 'pending', jsonb_build_object('tiktok_publish_id', 'legacy-settle'))
  RETURNING id INTO v_row_id;

  v_result := public.settle_tiktok_publish_attempt(v_row_id, 'legacy-settle', v_acct, 'success');
  ASSERT (v_result ->> 'settled') = 'true',
    'T6 a legacy row settles exactly as it does today';
  ASSERT (SELECT status FROM public.platform_posts WHERE id = v_row_id) = 'success',
    'T6 the legacy row is success';
END $$;

-- O1-O3: the guarded review orphan.
DO $$
DECLARE
  v_post uuid := '7c000001-0000-4000-8000-000000000001';
  v_acct uuid := '7a7a7a7a-aaaa-4111-8111-7a7a7a7a7a7a';
  v_result jsonb;
  v_refused boolean;
BEGIN
  v_result := public.settle_tiktok_orphan_publish(v_post, v_acct, 'publish-one', 'success');
  ASSERT (v_result ->> 'settled') = 'false' AND (v_result ->> 'reason') = 'target_exists',
    'O1 an orphan never creates a second row for a destination that already has one';

  v_refused := false;
  BEGIN
    PERFORM public.settle_tiktok_orphan_publish(v_post, '7b7b7b7b-aaaa-4111-8111-7b7b7b7b7b7b', 'publish-one', 'success');
  EXCEPTION WHEN foreign_key_violation THEN v_refused := true; END;
  ASSERT v_refused, 'O2 a foreign account is refused';

  DELETE FROM public.platform_posts WHERE post_id = v_post;
  v_result := public.settle_tiktok_orphan_publish(v_post, v_acct, 'publish-orphan', 'success', 'video-orphan');
  ASSERT (v_result ->> 'settled') = 'true',
    'O3 an orphan with no row settles under the parent lock';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = v_post AND platform = 'tiktok') = 1,
    'O3 the orphan wrote exactly one row';
END $$;

-- G1-G4: the grant surface and the function shape.
DO $$
DECLARE
  v_signature text[] := ARRAY[
    'public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb)',
    'public.claim_tiktok_publish_checks(integer, interval)',
    'public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)',
    'public.stop_tiktok_publish_polling(uuid, uuid, text)',
    'public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb)',
    'public.settle_tiktok_orphan_publish(uuid, uuid, text, text, text, text, text)',
    'public.reserve_tiktok_status_query(uuid, integer)'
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
             'public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb)'::regprocedure,
             'public.claim_tiktok_publish_checks(integer, interval)'::regprocedure,
             'public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)'::regprocedure,
             'public.stop_tiktok_publish_polling(uuid, uuid, text)'::regprocedure,
             'public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb)'::regprocedure,
             'public.settle_tiktok_orphan_publish(uuid, uuid, text, text, text, text, text)'::regprocedure,
             'public.reserve_tiktok_status_query(uuid, integer)'::regprocedure)),
    'G4 every function is SECURITY DEFINER with a pinned search_path';
END $$;

ROLLBACK;

\echo '=== tiktok_publish_attempts: ALL CHECKS PASSED ==='
