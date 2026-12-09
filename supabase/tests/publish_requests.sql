-- Durable "Publish now" and "Retry" requests (migration 20261106120000).
-- One transaction, synthetic fixtures, labelled ASSERTs, ROLLBACK, sentinel
-- last. Assumes the migration is applied. No secrets and no real accounts.
BEGIN;

DO $$
DECLARE
  u_a uuid := 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1';
  u_b uuid := 'b1b1b1b1-1111-4111-8111-b1b1b1b1b1b1';
  acct_fb uuid := 'a2a2a2a2-2222-4222-8222-a2a2a2a2a2a2';
  acct_ig uuid := 'a3a3a3a3-3333-4333-8333-a3a3a3a3a3a3';
  acct_th uuid := 'a4a4a4a4-4444-4444-8444-a4a4a4a4a4a4';
  acct_b  uuid := 'b2b2b2b2-2222-4222-8222-b2b2b2b2b2b2';
  p_new       uuid := 'c0000000-0000-4000-8000-000000000001';
  p_scheduled uuid := 'c0000000-0000-4000-8000-000000000002';
  p_failed    uuid := 'c0000000-0000-4000-8000-000000000003';
  p_partial   uuid := 'c0000000-0000-4000-8000-000000000004';
  p_running   uuid := 'c0000000-0000-4000-8000-000000000005';
  p_tiktok    uuid := 'c0000000-0000-4000-8000-000000000006';
  p_insert    uuid := 'c0000000-0000-4000-8000-000000000007';
  p_story     uuid := 'c0000000-0000-4000-8000-000000000008';
  p_leased    uuid := 'c0000000-0000-4000-8000-000000000009';
  p_marker    uuid := 'c0000000-0000-4000-8000-00000000000a';
  p_resched   uuid := 'c0000000-0000-4000-8000-00000000000b';
  p_feed_ok   uuid := 'c0000000-0000-4000-8000-00000000000e';
  p_all_ok    uuid := 'c0000000-0000-4000-8000-00000000000f';
  p_foreign   uuid := 'c0000000-0000-4000-8000-000000000010';
  p_array_md  uuid := 'c0000000-0000-4000-8000-000000000011';
  v_stamp timestamptz;
  v_result jsonb;
  v_rows int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_a, 'publish-requests-a@example.invalid'),
    (u_b, 'publish-requests-b@example.invalid');
  INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
  VALUES (u_a, -1, -1, -1), (u_b, -1, -1, -1)
  ON CONFLICT (user_id) DO UPDATE SET
    max_posts_per_day = EXCLUDED.max_posts_per_day,
    max_posts_per_month = EXCLUDED.max_posts_per_month,
    max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active) VALUES
    (acct_fb, u_a, 'facebook',  'pr-fb', 'pr_fb', 'tok-fb', true),
    (acct_ig, u_a, 'instagram', 'pr-ig', 'pr_ig', 'tok-ig', true),
    (acct_th, u_a, 'threads',   'pr-th', 'pr_th', 'tok-th', true),
    (acct_b,  u_b, 'facebook',  'pr-b',  'pr_b',  'tok-b',  true);

  INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, source) VALUES
    (p_new,       u_a, ARRAY['facebook'], 'pending',    NULL, 'manual'),
    (p_scheduled, u_a, ARRAY['facebook'], 'scheduled',  now() + interval '1 day', 'manual'),
    (p_failed,    u_a, ARRAY['facebook','instagram'], 'failed', NULL, 'manual'),
    (p_partial,   u_a, ARRAY['facebook','instagram'], 'completed', NULL, 'manual'),
    (p_running,   u_a, ARRAY['facebook'], 'processing', NULL, 'manual'),
    (p_tiktok,    u_a, ARRAY['tiktok'],   'pending',    NULL, 'tiktok_review');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status) VALUES
    (p_failed,  acct_fb, 'facebook',  'failed'),
    (p_failed,  acct_ig, 'instagram', 'failed'),
    (p_failed,  NULL,    'facebook',  'failed'),
    (p_partial, acct_fb, 'facebook',  'success'),
    (p_partial, acct_ig, 'instagram', 'failed');

  -- T1: the insert trigger pins a browser-supplied request time to the database clock.
  INSERT INTO public.posts (id, user_id, platforms, status, publish_requested_at, source)
  VALUES (p_insert, u_a, ARRAY['facebook'], 'pending', now() + interval '3 hours', 'manual');
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_insert) = now(),
    'T1 an inserted request time is pinned to now()';
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_new) IS NULL,
    'T2 a post inserted without a request keeps it NULL';
  -- T3: an edit that saves the post for immediate publishing is pinned the same way.
  UPDATE public.posts SET publish_requested_at = now() + interval '3 hours' WHERE id = p_new;
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_new) = now(),
    'T3 an edited request time is pinned to now()';
  UPDATE public.posts SET publish_requested_at = NULL WHERE id = p_new;

  -- I1-I4: "Publish now" on an unscheduled pending post.
  v_stamp := public.request_immediate_publish(p_new, u_a);
  ASSERT v_stamp = now(), 'I1 the owner''s pending post is stamped with now()';
  ASSERT (SELECT scheduled_at FROM public.posts WHERE id = p_new) IS NULL,
    'I2 an unscheduled post stays unscheduled (Calendar and Analytics do not see a schedule)';
  ASSERT (SELECT status FROM public.posts WHERE id = p_new) = 'pending',
    'I3 the stamp leaves the post pending for the claim';
  ASSERT EXISTS (
    SELECT 1 FROM public.posts
     WHERE id = p_new AND status IN ('pending', 'scheduled')
       AND publish_requested_at IS NOT NULL AND publish_requested_at <= now()
  ), 'I4 the scheduler''s request predicate selects the stamped post';

  -- I5/I6: the kick and the scheduler share one compare-and-set; one wins.
  UPDATE public.posts SET status = 'processing', processing_started_at = now()
   WHERE id = p_new AND publish_requested_at = v_stamp AND status IN ('pending', 'scheduled');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'I5 the first claim with the returned stamp moves the post to processing';
  UPDATE public.posts SET status = 'processing', processing_started_at = now()
   WHERE id = p_new AND publish_requested_at = v_stamp AND status IN ('pending', 'scheduled');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 0, 'I6 a second claim with the same stamp matches no row';

  -- I7: a scheduled post published early is re-timed to now, as before.
  v_stamp := public.request_immediate_publish(p_scheduled, u_a);
  ASSERT v_stamp = now(), 'I7 a scheduled post can be published now';
  ASSERT (SELECT scheduled_at FROM public.posts WHERE id = p_scheduled) = now(),
    'I7b its scheduled_at moves to the time it actually goes out';

  -- I8-I12: nothing else is stamped.
  ASSERT public.request_immediate_publish(p_failed, u_a) IS NULL, 'I8 a failed post is not stamped';
  ASSERT public.request_immediate_publish(p_partial, u_a) IS NULL, 'I9 a completed post is not stamped';
  ASSERT public.request_immediate_publish(p_running, u_a) IS NULL, 'I10 a processing post is not stamped';
  ASSERT public.request_immediate_publish(p_tiktok, u_a) IS NULL, 'I11 a TikTok review post is not stamped';
  ASSERT public.request_immediate_publish(p_insert, u_b) IS NULL, 'I12 another user cannot stamp the post';
  ASSERT public.request_immediate_publish('c0000000-0000-4000-8000-0000000000ff', u_a) IS NULL,
    'I13 a missing post returns NULL';

  -- R1-R6: retry of a failed post targets its failed accounts only.
  v_result := public.request_post_retry(p_failed, u_a);
  ASSERT v_result->>'status' = 'accepted', 'R1 a failed post can be retried';
  ASSERT (SELECT array_agg(x ORDER BY x) FROM jsonb_array_elements_text(v_result->'account_ids') x)
         = (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[acct_fb::text, acct_ig::text]) x),
    'R2 the targets are the accounts with a failed result';
  ASSERT (SELECT status FROM public.posts WHERE id = p_failed) = 'pending',
    'R3 the retried post is pending for the claim';
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_failed) = now(),
    'R4 the retry is stamped';
  ASSERT (SELECT (metadata->'retry_request'->>'requested_at')::timestamptz = publish_requested_at
            AND metadata->'retry_request'->>'prior_status' = 'failed'
            FROM public.posts WHERE id = p_failed),
    'R5 the retry marker carries the same timestamp and the prior status';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = p_failed) = 1,
    'R6 the targeted failed results are cleared; the account-less one is kept on record';

  -- R7: a double click finds the post pending and starts nothing.
  v_result := public.request_post_retry(p_failed, u_a);
  ASSERT v_result->>'reason' = 'not_retryable', 'R7 a second retry of a queued post is refused';

  -- R7b: "Publish now" on a queued retry keeps the retry's stamp and marker.
  -- The fixture ages the stamp, which the pin trigger would reset to now().
  -- PR 1 (Appendix A r4805463447): the attempt identity lives in the column
  -- retry_request_at, so the fixture ages the column with the stamp. The
  -- marker alone no longer decides: see R7d.
  PERFORM set_config('session_replication_role', 'replica', true);
  UPDATE public.posts
     SET publish_requested_at = now() - interval '1 minute',
         retry_request_at = now() - interval '1 minute',
         metadata = jsonb_set(metadata, '{retry_request,requested_at}', to_jsonb(now() - interval '1 minute'))
   WHERE id = p_failed;
  PERFORM set_config('session_replication_role', 'origin', true);
  ASSERT public.request_immediate_publish(p_failed, u_a) = now() - interval '1 minute',
    'R7b publish-now returns the queued retry''s stamp instead of orphaning its marker';
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_failed) = now() - interval '1 minute',
    'R7c the queued retry''s stamp is unchanged';

  -- R7d (PR 1, Appendix A r4805463447): the column is the authority. A
  -- marker that the owner wrote on a row that is already classified does not
  -- make the row a queued retry, so it cannot keep an earlier-day request
  -- alive.
  DECLARE
    p_forged uuid := gen_random_uuid();
  BEGIN
    INSERT INTO public.posts (id, user_id, platforms, status, source, publish_requested_at, metadata)
    VALUES (p_forged, u_a, ARRAY['facebook'], 'pending', 'manual', now() - interval '1 day',
            jsonb_build_object('retry_request', jsonb_build_object('requested_at', now() - interval '1 day')));
    ASSERT NOT public.publish_request_is_retry((SELECT p FROM public.posts p WHERE p.id = p_forged)),
      'R7d a marker alone does not make a classified row a queued retry';
    ASSERT (SELECT retry_request_at IS NULL FROM public.posts WHERE id = p_forged),
      'R7e the attempt identity is the column, and it is empty for an ordinary request';
  END;

  -- R8/R9: a partly published post retries only the account that failed.
  v_result := public.request_post_retry(p_partial, u_a);
  ASSERT v_result->'account_ids' = to_jsonb(ARRAY[acct_ig]), 'R8 the successful account is not republished';
  ASSERT v_result->'platforms' = to_jsonb(ARRAY['instagram']), 'R9 the platforms follow the targets';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = p_partial AND status = 'success') = 1,
    'R9b the success result is kept';

  -- R10/R11: explicit accounts drop successes and other users' accounts.
  UPDATE public.posts SET status = 'completed' WHERE id = p_partial;
  v_result := public.request_post_retry(p_partial, u_a, ARRAY[acct_fb, acct_th, acct_b]);
  ASSERT v_result->'account_ids' = to_jsonb(ARRAY[acct_th]),
    'R10 explicit targets keep only the owner''s accounts that have not succeeded';
  UPDATE public.posts SET status = 'completed' WHERE id = p_partial;
  v_result := public.request_post_retry(p_partial, u_a, ARRAY[acct_fb]);
  ASSERT v_result->>'reason' = 'no_targets', 'R11 a retry with nothing left to publish is refused';

  -- R12-R14: refusals.
  ASSERT public.request_post_retry(p_partial, u_b)->>'reason' = 'not_found',
    'R12 another user''s post reads as not found';
  ASSERT public.request_post_retry(p_running, u_a)->>'reason' = 'not_retryable',
    'R13 a processing post cannot be retried';
  UPDATE public.posts SET status = 'failed' WHERE id = p_tiktok;
  ASSERT public.request_post_retry(p_tiktok, u_a)->>'reason' = 'not_retryable',
    'R14 a TikTok review post is retried in TikTok review, not here';

  -- R15: an Instagram story that went live does not stop the feed post's retry.
  INSERT INTO public.posts (id, user_id, platforms, status, source)
  VALUES (p_story, u_a, ARRAY['instagram'], 'completed', 'manual');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data) VALUES
    (p_story, acct_ig, 'instagram', 'success', '{"ig_post_subtype": "story"}'),
    (p_story, acct_ig, 'instagram', 'failed', NULL);
  v_result := public.request_post_retry(p_story, u_a);
  ASSERT v_result->'account_ids' = to_jsonb(ARRAY[acct_ig]),
    'R15 the account whose story succeeded is retried for its failed feed post';
  ASSERT (SELECT count(*) FROM public.platform_posts WHERE post_id = p_story AND status = 'success') = 1,
    'R15b the story''s success result is kept for process-post''s retry guard';

  -- R18/R19: Instagram feed post live, story failed: the story is retried. Both live: nothing is.
  INSERT INTO public.posts (id, user_id, platforms, status, source) VALUES
    (p_feed_ok, u_a, ARRAY['instagram'], 'completed', 'manual'),
    (p_all_ok,  u_a, ARRAY['instagram'], 'completed', 'manual');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data) VALUES
    (p_feed_ok, acct_ig, 'instagram', 'success', '{"ig_post_subtype": "feed"}'),
    (p_feed_ok, acct_ig, 'instagram', 'failed',  '{"ig_post_subtype": "story"}'),
    (p_all_ok,  acct_ig, 'instagram', 'success', '{"ig_post_subtype": "feed"}'),
    (p_all_ok,  acct_ig, 'instagram', 'success', '{"ig_post_subtype": "story"}');
  ASSERT public.request_post_retry(p_feed_ok, u_a, ARRAY[acct_ig])->'account_ids' = to_jsonb(ARRAY[acct_ig]),
    'R18 the account whose feed post is live is retried for its failed story';
  ASSERT public.request_post_retry(p_all_ok, u_a, ARRAY[acct_ig])->>'reason' = 'no_targets',
    'R19 an Instagram account with nothing failed is not retried';

  -- R16/R17: an agent retry's live action lease blocks a second run; an expired one does not.
  INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
  VALUES (p_leased, u_a, ARRAY['facebook'], 'failed', 'manual', gen_random_uuid(), now());
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_leased, acct_fb, 'facebook', 'failed');
  ASSERT public.request_post_retry(p_leased, u_a)->>'reason' = 'not_retryable',
    'R16 a post under a live agent retry lease is not retried again';
  UPDATE public.posts SET action_claimed_at = now() - interval '20 minutes' WHERE id = p_leased;
  ASSERT public.request_post_retry(p_leased, u_a)->>'status' = 'accepted',
    'R17 an expired lease no longer blocks a retry';

  -- R20: a failed result naming another user's account is never an inferred target.
  INSERT INTO public.posts (id, user_id, platforms, status, source)
  VALUES (p_foreign, u_a, ARRAY['facebook'], 'failed', 'manual');
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status) VALUES
    (p_foreign, acct_fb, 'facebook', 'failed'),
    (p_foreign, acct_b,  'facebook', 'failed');
  ASSERT public.request_post_retry(p_foreign, u_a)->'account_ids' = to_jsonb(ARRAY[acct_fb]),
    'R20 inferred targets keep only the owner''s accounts';
  ASSERT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p_foreign AND social_account_id = acct_b),
    'R20b the other user''s result row is left alone';

  -- R21: metadata that is not an object is replaced, so the marker is a real key.
  INSERT INTO public.posts (id, user_id, platforms, status, source, metadata)
  VALUES (p_array_md, u_a, ARRAY['facebook'], 'failed', 'manual', '["x"]'::jsonb);
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p_array_md, acct_fb, 'facebook', 'failed');
  ASSERT public.request_post_retry(p_array_md, u_a)->>'status' = 'accepted', 'R21 retry accepted';
  ASSERT (SELECT jsonb_typeof(metadata) = 'object' AND metadata ? 'retry_request'
            FROM public.posts WHERE id = p_array_md),
    'R21b the retry marker is stored as an object key';

  -- M1: a malformed retry marker written by the owner does not break "Publish now".
  INSERT INTO public.posts (id, user_id, platforms, status, source, metadata)
  VALUES (p_marker, u_a, ARRAY['facebook'], 'pending', 'manual', '{"retry_request": {"requested_at": "garbage"}}');
  ASSERT public.request_immediate_publish(p_marker, u_a) = now(),
    'M1 a malformed marker reads as no queued retry';

  -- S1-S3: a later reschedule or unschedule beats a request nobody has claimed.
  INSERT INTO public.posts (id, user_id, platforms, status, source)
  VALUES (p_resched, u_a, ARRAY['facebook'], 'pending', 'manual');
  PERFORM public.request_immediate_publish(p_resched, u_a);
  UPDATE public.posts SET scheduled_at = now() + interval '1 day', status = 'scheduled' WHERE id = p_resched;
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_resched) IS NULL,
    'S1 rescheduling drops the unclaimed publish request';
  UPDATE public.posts SET scheduled_at = NULL, status = 'pending' WHERE id = p_scheduled;
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_scheduled) IS NULL,
    'S2 unscheduling a post published early drops its unclaimed request';
  UPDATE public.posts SET scheduled_at = now() + interval '1 day' WHERE id = p_failed;
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = p_failed) = now() - interval '1 minute',
    'S3 a queued retry keeps its request so its marker still applies';
  -- Replacement media commits only with retry admission and must belong to the post owner.
  DECLARE
    p_replace uuid := gen_random_uuid();
    p_blocked uuid := gen_random_uuid();
    p_mixed uuid := gen_random_uuid();
    acct_yt uuid := gen_random_uuid();
    saved_result uuid := gen_random_uuid();
    m_original uuid := gen_random_uuid();
    m_new uuid := gen_random_uuid();
    m_foreign uuid := gen_random_uuid();
  BEGIN
    INSERT INTO public.media_files (id, user_id, file_path, file_type, file_size, mime_type, storage_bucket) VALUES
      (m_original, u_a, 'fixture/original.jpg', 'image', 10, 'image/jpeg', 'media'),
      (m_new, u_a, 'fixture/replacement.jpg', 'image', 10, 'image/jpeg', 'media'),
      (m_foreign, u_b, 'fixture/foreign.jpg', 'image', 10, 'image/jpeg', 'media');
    INSERT INTO public.posts (id, user_id, status, platforms, media_file_ids) VALUES
      (p_replace, u_a, 'failed', ARRAY['facebook'], ARRAY[m_original]),
      (p_blocked, u_a, 'failed', ARRAY['facebook'], ARRAY[m_original]);
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status, response_data) VALUES
      (p_replace, acct_fb, 'facebook', 'failed', '{}'::jsonb),
      (p_blocked, acct_fb, 'facebook', 'failed', '{"publish_outcome":"uncertain"}'::jsonb);

    INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, access_token, is_active)
    VALUES (acct_yt, u_a, 'youtube', 'retry-media-fixture-channel', 'fixture-token', true);
    INSERT INTO public.posts (id, user_id, status, platforms, media_file_ids)
    VALUES (p_mixed, u_a, 'completed', ARRAY['facebook','youtube'], ARRAY[m_original]);
    INSERT INTO public.platform_posts (id, post_id, social_account_id, platform, status, platform_post_id)
    VALUES (gen_random_uuid(), p_mixed, acct_fb, 'facebook', 'failed', NULL),
           (saved_result, p_mixed, acct_yt, 'youtube', 'success', 'fixturevid1');
    INSERT INTO public.youtube_upload_sessions
      (user_id, post_id, social_account_id, platform_post_id, media_file_id, media_size, total_bytes,
       upload_body, upload_settings, content_fence, state, video_id)
    VALUES (u_a, p_mixed, acct_yt, saved_result, m_original, 10, 10,
            '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'uploaded', 'fixturevid1');

    v_result := public.request_post_retry_with_media(p_mixed, u_a, ARRAY[m_new], ARRAY[acct_fb,acct_yt]);
    ASSERT v_result ->> 'status' = 'accepted' AND v_result -> 'account_ids' = to_jsonb(ARRAY[acct_fb]),
      'replacement accepts only the eligible target of a mixed retry';
    ASSERT (SELECT media_file_ids = ARRAY[m_new] AND status = 'pending' FROM public.posts WHERE id=p_mixed),
      'mixed retry commits replacement media';
    ASSERT (SELECT status = 'success' AND platform_post_id = 'fixturevid1' FROM public.platform_posts WHERE id=saved_result),
      'mixed retry preserves the successful result';
    ASSERT (SELECT state = 'uploaded' AND video_id = 'fixturevid1' AND media_file_id = m_original
              FROM public.youtube_upload_sessions WHERE post_id=p_mixed AND social_account_id=acct_yt),
      'mixed retry preserves the original YouTube receipt and media binding';

    ASSERT NOT has_function_privilege('authenticated', 'public.request_post_retry_with_media(uuid,uuid,uuid[],uuid[])', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.request_post_retry_with_media(uuid,uuid,uuid[],uuid[])', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.request_post_retry_with_media(uuid,uuid,uuid[],uuid[])', 'EXECUTE'),
      'replacement accepts a service role caller only';
    v_result := public.request_post_retry_with_media(p_replace, u_a, ARRAY[m_foreign]);
    ASSERT v_result ->> 'reason' = 'invalid_media', 'foreign media is refused';
    ASSERT (SELECT media_file_ids = ARRAY[m_original] AND status = 'failed' FROM public.posts WHERE id=p_replace),
      'foreign media leaves the original post intact';
    v_result := public.request_post_retry_with_media(p_blocked, u_a, ARRAY[m_new]);
    ASSERT v_result ->> 'reason' = 'no_targets', 'uncertain target remains blocked';
    ASSERT (SELECT media_file_ids = ARRAY[m_original] AND status = 'failed' FROM public.posts WHERE id=p_blocked),
      'refused retry leaves the original media intact';
    v_result := public.request_post_retry_with_media(p_replace, u_a, ARRAY[m_new]);
    ASSERT v_result ->> 'status' = 'accepted', 'owned media can be retried';
    ASSERT (SELECT media_file_ids = ARRAY[m_new] AND status = 'pending' FROM public.posts WHERE id=p_replace),
      'accepted request queues the same post with replacement media';
  END;

  -- A1-A14: the processing claim of an agent action. The agent route reads its
  -- results, then the worker publishes; the gate between them decides, under
  -- the lock of the post, whether the destinations are still safe to publish
  -- to.
  DECLARE
    p_claim uuid := gen_random_uuid();
    p_race uuid := gen_random_uuid();
    p_race_claim uuid := gen_random_uuid();
    p_pending uuid := gen_random_uuid();
    p_published uuid := gen_random_uuid();
    p_session uuid := gen_random_uuid();
    p_lease uuid := gen_random_uuid();
    p_expired uuid := gen_random_uuid();
    p_foreign_target uuid := gen_random_uuid();
    p_running uuid := gen_random_uuid();
    p_media uuid := gen_random_uuid();
    acct_yt uuid := gen_random_uuid();
    v_claim_result jsonb;
  BEGIN
    INSERT INTO public.media_files (id, user_id, file_path, file_type, file_size, mime_type, storage_bucket)
    VALUES (p_media, u_a, 'fixture/agent-action.jpg', 'image', 10, 'image/jpeg', 'media');

    -- A1: the live lease of the owner claims the post for processing.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_lease, u_a, ARRAY['facebook'], 'failed', 'manual', p_claim, now());
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_lease, acct_fb, 'facebook', 'failed');
    v_claim_result := public.claim_post_action_processing(p_lease, u_a, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'status' = 'claimed', 'A1 the live lease claims the post for processing';
    ASSERT v_claim_result -> 'account_ids' = to_jsonb(ARRAY[acct_fb]), 'A1b the claim names the targets';
    ASSERT (SELECT status = 'processing' AND processing_started_at IS NOT NULL
              FROM public.posts WHERE id = p_lease),
      'A1c the post moves to processing';

    -- A2: a claim that is not the one on the row may not publish.
    v_claim_result := public.claim_post_action_processing(p_lease, u_a, gen_random_uuid(), ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'claim_not_live', 'A2 another claim may not publish';

    -- A3: a lease that ran out may not publish, and the post keeps its status.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_expired, u_a, ARRAY['facebook'], 'failed', 'manual', p_claim, now() - interval '20 minutes');
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_expired, acct_fb, 'facebook', 'failed');
    v_claim_result := public.claim_post_action_processing(p_expired, u_a, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'claim_not_live', 'A3 an expired lease may not publish';
    ASSERT (SELECT status = 'failed' FROM public.posts WHERE id = p_expired),
      'A3b the refused post keeps its status';

    -- A4: another user's post is not found, and its row is untouched.
    v_claim_result := public.claim_post_action_processing(p_lease, u_b, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'not_found', 'A4 another user''s post reads as not found';

    -- A5: a post that is being published is not claimed for a second publish.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_running, u_a, ARRAY['facebook'], 'processing', 'manual', p_claim, now());
    v_claim_result := public.claim_post_action_processing(p_running, u_a, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'not_terminal', 'A5 a processing post is not claimed again';

    -- A6: a target that is not the caller's own account is not a target.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_foreign_target, u_a, ARRAY['facebook'], 'failed', 'manual', p_claim, now());
    v_claim_result := public.claim_post_action_processing(p_foreign_target, u_a, p_claim, ARRAY[acct_b]);
    ASSERT v_claim_result ->> 'reason' = 'no_targets', 'A6 another user''s account is not a target';

    -- A7: THE RACE. The caller read its results and chose this destination;
    -- then a durable writer marked the destination as one that may already
    -- hold the publication, before the worker claimed the post. The gate sees
    -- the marker, because it reads the durable rows under the lock of the
    -- post, and it refuses before any provider is touched.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_race, u_a, ARRAY['facebook'], 'failed', 'manual', p_race_claim, now());
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_race, acct_fb, 'facebook', 'failed');
    -- The application-side read happened here: the row is a plain failure, so
    -- the route picked this account. The marker is written AFTER that read.
    UPDATE public.platform_posts
       SET response_data = '{"publish_outcome":"uncertain"}'::jsonb
     WHERE post_id = p_race AND social_account_id = acct_fb;
    v_claim_result := public.claim_post_action_processing(p_race, u_a, p_race_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'targets_not_admissible',
      'A7 a destination marked after the read refuses the publish';
    ASSERT v_claim_result -> 'blocked' -> 0 ->> 'account_id' = acct_fb::text
       AND v_claim_result -> 'blocked' -> 0 ->> 'reason' = 'publish_outcome_protected',
      'A7b the refusal names the destination and the reason';
    ASSERT (SELECT status = 'failed' AND processing_started_at IS NULL FROM public.posts WHERE id = p_race),
      'A7c the refused post is left exactly as it was';
    ASSERT EXISTS (SELECT 1 FROM public.platform_posts
                    WHERE post_id = p_race AND social_account_id = acct_fb
                      AND response_data ->> 'publish_outcome' = 'uncertain'),
      'A7d the evidence of the uncertain outcome is kept';

    -- A8: a publish that is still going out is not published again.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_pending, u_a, ARRAY['facebook'], 'failed', 'manual', p_claim, now());
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_pending, acct_fb, 'facebook', 'pending');
    v_claim_result := public.claim_post_action_processing(p_pending, u_a, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'targets_not_admissible',
      'A8 a publish that is still going out refuses the retry';
    ASSERT v_claim_result -> 'blocked' -> 0 ->> 'reason' = 'publish_in_flight',
      'A8b the refusal names the in-flight publish';

    -- A9: a destination that already published is not published again.
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_published, u_a, ARRAY['facebook'], 'failed', 'manual', p_claim, now());
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_published, acct_fb, 'facebook', 'failed'),
           (p_published, acct_fb, 'facebook', 'success');
    v_claim_result := public.claim_post_action_processing(p_published, u_a, p_claim, ARRAY[acct_fb]);
    ASSERT v_claim_result ->> 'reason' = 'targets_not_admissible',
      'A9 a destination that already published refuses the retry';
    ASSERT v_claim_result -> 'blocked' -> 0 ->> 'reason' = 'already_published',
      'A9b the refusal names the publication that already happened';

    -- A10: a YouTube upload that may have created a video is not published
    -- again, for the same reason.
    INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, access_token, is_active)
    VALUES (acct_yt, u_a, 'youtube', 'agent-action-fixture-channel', 'fixture-token', true);
    INSERT INTO public.posts (id, user_id, platforms, status, source, action_claim_id, action_claimed_at)
    VALUES (p_session, u_a, ARRAY['youtube'], 'failed', 'manual', p_claim, now());
    INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
    VALUES (p_session, acct_yt, 'youtube', 'failed');
    INSERT INTO public.youtube_upload_sessions
      (user_id, post_id, social_account_id, media_file_id, media_size, total_bytes,
       upload_body, upload_settings, content_fence, state, video_may_exist)
    VALUES (u_a, p_session, acct_yt, p_media, 10, 10,
            '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 'reconcile', true);
    v_claim_result := public.claim_post_action_processing(p_session, u_a, p_claim, ARRAY[acct_yt]);
    ASSERT v_claim_result ->> 'reason' = 'targets_not_admissible',
      'A10 a YouTube upload that may hold a video refuses the retry';
    ASSERT v_claim_result -> 'blocked' -> 0 ->> 'reason' = 'youtube_upload_in_flight',
      'A10b the refusal names the upload in flight';

    -- A11: the shared reason is the same one the retry contract asks.
    ASSERT public.post_retry_block_reason(p_race, acct_fb) = 'publish_outcome_protected',
      'A11 the shared helper names the protected destination';
    ASSERT public.post_retry_block_reason(p_pending, acct_fb) = 'publish_in_flight',
      'A11b the shared helper names the in-flight publish';
    ASSERT public.post_retry_block_reason(p_lease, acct_fb) IS NULL,
      'A11c a destination with nothing against it has no reason';

    -- A12-A14: the gate is the service role's alone, and it is definer with
    -- its search path pinned.
    ASSERT NOT has_function_privilege('authenticated', 'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.claim_post_action_processing(uuid,uuid,uuid,uuid[])', 'EXECUTE'),
      'A12 the gate accepts a service role caller only';
    ASSERT NOT has_function_privilege('authenticated', 'public.post_retry_block_reason(uuid,uuid)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.post_retry_block_reason(uuid,uuid)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.post_retry_block_reason(uuid,uuid)', 'EXECUTE'),
      'A13 the shared reason is a service role helper';
    ASSERT (SELECT bool_and(prosecdef AND 'search_path=public' = ANY (proconfig))
              FROM pg_proc
             WHERE oid IN ('public.claim_post_action_processing(uuid,uuid,uuid,uuid[])'::regprocedure,
                           'public.post_retry_block_reason(uuid,uuid)'::regprocedure)),
      'A14 both functions are SECURITY DEFINER with search_path pinned';
  END;

END $$;

-- G1-G8: privileges, definer settings and the due-row index.
DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated', 'public.request_immediate_publish(uuid, uuid)', 'EXECUTE'),
    'G1 authenticated cannot stamp a publish';
  ASSERT NOT has_function_privilege('anon', 'public.request_immediate_publish(uuid, uuid)', 'EXECUTE'),
    'G2 anon cannot stamp a publish';
  ASSERT has_function_privilege('service_role', 'public.request_immediate_publish(uuid, uuid)', 'EXECUTE'),
    'G3 the service role can stamp a publish';
  ASSERT NOT has_function_privilege('authenticated', 'public.request_post_retry(uuid, uuid, uuid[])', 'EXECUTE'),
    'G4 authenticated cannot queue a retry';
  ASSERT NOT has_function_privilege('anon', 'public.request_post_retry(uuid, uuid, uuid[])', 'EXECUTE'),
    'G5 anon cannot queue a retry';
  ASSERT has_function_privilege('service_role', 'public.request_post_retry(uuid, uuid, uuid[])', 'EXECUTE'),
    'G6 the service role can queue a retry';
  ASSERT (SELECT bool_and(prosecdef AND 'search_path=public' = ANY (proconfig))
            FROM pg_proc
           WHERE oid IN ('public.request_immediate_publish(uuid, uuid)'::regprocedure,
                         'public.request_post_retry(uuid, uuid, uuid[])'::regprocedure)),
    'G7 both functions are SECURITY DEFINER with search_path pinned';
  ASSERT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'posts_publish_requested_due_idx'),
    'G8 the due-request index exists';
END $$;

ROLLBACK;

-- S4-S5: the browser reschedules as authenticated. Regression (PR #390 review):
-- the reschedule trigger called a helper authenticated may not execute, which
-- failed every browser reschedule, with or without a request. Own transaction:
-- PL/pgSQL checks that privilege once per transaction, so an earlier firing as
-- the superuser would hide it.
BEGIN;
INSERT INTO auth.users (id, email) VALUES ('a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', 'publish-requests-a@example.invalid');
INSERT INTO public.user_quotas (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
VALUES ('a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', -1, -1, -1)
ON CONFLICT (user_id) DO UPDATE SET
  max_posts_per_day = EXCLUDED.max_posts_per_day,
  max_posts_per_month = EXCLUDED.max_posts_per_month,
  max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;
INSERT INTO public.posts (id, user_id, platforms, status, scheduled_at, publish_requested_at, source) VALUES
  ('c0000000-0000-4000-8000-00000000000c', 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', ARRAY['facebook'], 'scheduled', now() + interval '1 day', NULL, 'manual'),
  ('c0000000-0000-4000-8000-00000000000d', 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', ARRAY['facebook'], 'pending', NULL, now(), 'manual');
SELECT set_config('request.jwt.claims', '{"sub":"a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.sub', 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1', true);
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_rows int;
BEGIN
  UPDATE public.posts SET scheduled_at = scheduled_at + interval '1 hour'
   WHERE id = 'c0000000-0000-4000-8000-00000000000c';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  ASSERT v_rows = 1, 'S4 the owner can reschedule a post that has no request';
  UPDATE public.posts SET scheduled_at = now() + interval '1 day', status = 'scheduled'
   WHERE id = 'c0000000-0000-4000-8000-00000000000d';
  ASSERT (SELECT publish_requested_at FROM public.posts WHERE id = 'c0000000-0000-4000-8000-00000000000d') IS NULL,
    'S5 an owner reschedule drops the unclaimed request';
END $$;
ROLLBACK;

\echo '=== publish_requests: ALL CHECKS PASSED ==='
