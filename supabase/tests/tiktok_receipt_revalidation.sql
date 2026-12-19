-- supabase/tests/tiktok_receipt_revalidation.sql
-- The claim of a post whose TikTok result row is gone, the sweep that keeps
-- retrying its close, and the fair claim of its saved events (migration
-- 20261216170000). One transaction, synthetic fixtures, labelled ASSERTs,
-- ROLLBACK, sentinel last. No secrets and no real accounts.
--
-- What it proves, case by case (each one used to fail at fb34be4d2):
--   R1  a sole TikTok destination disconnected after the attempt is claimed
--       once, with the real parent status, and a second claim is refused;
--   R2  a fan-out the worker closed while the row was pending (closed, not
--       ready) is closed from the receipt without widening its scope;
--   R3  a receipt that settled inside the quiet window, and a live settlement
--       that won before the disconnect, are closed by the sweep afterwards;
--   R4  a COMPLETED post with an unknown sibling is never reversed to failed by
--       the claim's revalidation, and the real queue path reaches the claim;
--   R5  a true failure, a cancelled receipt and a mixed live + detached post
--       report the status the receipt and the rows decide;
--   R6  edited, cancelled and superseded posts stay where they were;
--   R7  an ambiguous destination is refused, logged once and never guessed;
--   R8  the evidence is never believed on its own: a tampered scope, a stray
--       receipt and a legacy post keep the strict behaviour;
--   E1-E4  the saved-event claim skips evidence that cannot apply and rotates;
--   F1  the sweep's receipt window rotates, so refusing posts cannot hide a
--       closable one;
--   N1  the detached summary carries platform and status only - no URL.
BEGIN;

-- ---------------------------------------------------------------------------
-- Fixtures: two owners and the helpers that build one attempt per case.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    ('7e7e7e7e-1111-4111-8111-7e7e7e7e7e7e', 'tiktok-revalidation-a@example.invalid'),
    ('7f7f7f7f-2222-4222-8222-7f7f7f7f7f7f', 'tiktok-revalidation-b@example.invalid');
  INSERT INTO public.user_quotas
    (user_id, max_posts_per_day, max_posts_per_month, max_media_uploads_per_day)
  VALUES
    ('7e7e7e7e-1111-4111-8111-7e7e7e7e7e7e', -1, -1, -1),
    ('7f7f7f7f-2222-4222-8222-7f7f7f7f7f7f', -1, -1, -1)
  ON CONFLICT (user_id) DO UPDATE SET
    max_posts_per_day = EXCLUDED.max_posts_per_day,
    max_posts_per_month = EXCLUDED.max_posts_per_month,
    max_media_uploads_per_day = EXCLUDED.max_media_uploads_per_day;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.content(p_post uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT public.tiktok_publish_canonical_content(p) FROM public.posts p WHERE p.id = p_post;
$$;

CREATE OR REPLACE FUNCTION pg_temp.account(p_platform text, p_identity text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (v_id, '7e7e7e7e-1111-4111-8111-7e7e7e7e7e7e', p_platform, p_identity, p_identity, 'tok-' || p_identity, true);
  RETURN v_id;
END $$;

-- One processing post whose attempt started `p_age` ago, enrolled for its
-- notification recovery exactly as the worker enrolls it.
CREATE OR REPLACE FUNCTION pg_temp.post(
  p_targets uuid[], p_caption text, p_age interval DEFAULT interval '60 minutes', p_id uuid DEFAULT gen_random_uuid()
)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  v_id uuid := p_id;
  v_started timestamptz := now() - p_age;
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption, metadata)
  VALUES (v_id, '7e7e7e7e-1111-4111-8111-7e7e7e7e7e7e', ARRAY['tiktok', 'facebook'], 'processing', v_started,
          p_caption, jsonb_build_object('selected_account_ids', to_jsonb(p_targets)));
  PERFORM public.enroll_post_notification_recovery(v_id, v_started, pg_temp.content(v_id), p_targets, ARRAY[]::uuid[]);
  RETURN v_id;
END $$;

-- The worker's own record of a TikTok publish: the pending row and the receipt.
CREATE OR REPLACE FUNCTION pg_temp.record(p_post uuid, p_acct uuid, p_publish text, p_targets uuid[]) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_result jsonb;
BEGIN
  v_result := public.record_tiktok_publish_attempt(
    p_post, p_acct, (SELECT processing_started_at FROM public.posts WHERE id = p_post), p_publish, '{}'::jsonb,
    pg_temp.content(p_post), NULL, p_targets,
    (SELECT platform_user_id FROM public.social_accounts WHERE id = p_acct));
  ASSERT (v_result ->> 'recorded')::boolean IS TRUE, format('the attempt is recorded: %s', v_result);
  RETURN (v_result ->> 'platform_post_id')::uuid;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.candidate(p_post uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT metadata -> 'legacy_notification_candidate' FROM public.posts WHERE id = p_post;
$$;

CREATE OR REPLACE FUNCTION pg_temp.started(p_post uuid) RETURNS timestamptz
LANGUAGE sql STABLE AS $$ SELECT processing_started_at FROM public.posts WHERE id = p_post; $$;

CREATE OR REPLACE FUNCTION pg_temp.status(p_post uuid) RETURNS text
LANGUAGE sql STABLE AS $$ SELECT status FROM public.posts WHERE id = p_post; $$;

CREATE OR REPLACE FUNCTION pg_temp.claim(p_post uuid) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT public.claim_legacy_notification_candidate(p_post, pg_temp.started(p_post), pg_temp.content(p_post));
$$;

-- What the consumer does when the listed row has vanished: the queue hands the
-- candidate out, the consumer refreshes it before reading it, the old candidate
-- id is refused, and the refreshed id is claimed. The send-once marker is spent
-- only by that last claim.
CREATE OR REPLACE FUNCTION pg_temp.claim_via_queue(p_post uuid) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  work record;
  queued integer := 0;
  refreshed jsonb;
  stale jsonb;
  result jsonb;
BEGIN
  FOR work IN SELECT * FROM public.claim_post_completion_work(200, interval '3 minutes') LOOP
    IF work.post_id = p_post THEN
      queued := queued + 1;
      refreshed := public.refresh_legacy_notification_candidate(p_post, work.attempt_started_at, pg_temp.content(p_post));
      ASSERT (refreshed ->> 'refreshed')::boolean IS TRUE,
        format('the stale candidate is refreshed before it is read: %s', refreshed);
      ASSERT (public.refresh_legacy_notification_candidate(p_post, work.attempt_started_at, pg_temp.content(p_post)) ->> 'refreshed')::boolean IS NOT TRUE,
        'a second refresh changes nothing';
      ASSERT (SELECT metadata ->> 'final_notified_at' FROM public.posts WHERE id = p_post) IS NULL,
        'the refresh never stamps the send-once marker';
      stale := public.claim_legacy_notification_candidate(
        p_post, work.attempt_started_at, pg_temp.content(p_post), work.candidate_id, interval '3 minutes', work.claim_id);
      ASSERT (stale ->> 'claimed')::boolean IS NOT TRUE AND stale ->> 'reason' = 'candidate_id_mismatch',
        format('the dispatched candidate id is refused after the refresh: %s', stale);
      ASSERT (SELECT metadata ->> 'final_notified_at' FROM public.posts WHERE id = p_post) IS NULL,
        'the refused claim never stamps the send-once marker';
      result := public.claim_legacy_notification_candidate(
        p_post, work.attempt_started_at, pg_temp.content(p_post),
        (pg_temp.candidate(p_post) ->> 'candidate_id')::uuid, interval '3 minutes', work.claim_id);
    END IF;
  END LOOP;
  ASSERT queued = 1, format('the queue handed the post out exactly once (%s)', queued);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.quiet(p_interval interval) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION public.tiktok_publish_attempt_quiet_after() RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $q$ SELECT interval %L $q$',
    p_interval::text);
END $$;

CREATE OR REPLACE FUNCTION pg_temp.bucket(p_bucket bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION public.tiktok_receipt_rotation_bucket() RETURNS bigint LANGUAGE sql STABLE SET search_path = public, pg_temp AS $q$ SELECT %s::bigint $q$',
    p_bucket);
END $$;

-- ---------------------------------------------------------------------------
-- R1: a sole destination, disconnected after the attempt.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r1');
  p uuid;
  result jsonb;
  before_candidate uuid;
  claim jsonb;
  work record;
  queued integer := 0;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r1');
  PERFORM pg_temp.record(p, tt, 'r1-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p),
    'R1 the result row went with the account';

  result := public.settle_tiktok_attempt_receipt(p, 'r1-publish', 'tt-r1', 'success');
  ASSERT result #>> '{parent,closed}' = 'true', format('R1 the receipt closes the parent: %s', result);
  ASSERT pg_temp.status(p) = 'completed', 'R1 the parent is completed';
  ASSERT pg_temp.candidate(p) ->> 'ready' = 'true' AND pg_temp.candidate(p) ->> 'status' = 'completed',
    'R1 the candidate is ready and completed';
  ASSERT pg_temp.candidate(p) -> 'target_account_ids' = to_jsonb(ARRAY[tt]),
    'R1 the frozen scope is not rewritten: the removed account stays in it';
  before_candidate := (pg_temp.candidate(p) ->> 'candidate_id')::uuid;

  -- The real queue: a candidate with no result row at all is still dispatched
  -- (blocker 3's actual path), and claimed through its scheduling claim.
  FOR work IN SELECT * FROM public.claim_post_completion_work(200, interval '3 minutes') LOOP
    IF work.post_id = p THEN
      queued := queued + 1;
      ASSERT work.kind = 'notification_only', format('R1 the queue dispatches a notification-only run: %s', work.kind);
      ASSERT work.candidate_id = before_candidate, 'R1 the queue binds the prepared candidate';
      -- A stale pre-read must leave both the send marker and the lease usable.
      claim := public.claim_legacy_notification_snapshot(
        p, work.attempt_started_at, pg_temp.content(p),
        '{"status":"completed","authorized_platform_post_ids":[],"detached_results":[]}'::jsonb,
        work.candidate_id, interval '3 minutes', work.claim_id);
      ASSERT claim @> '{"claimed":false,"reason":"snapshot_changed"}'::jsonb,
        format('R1 stale results cannot consume a notification: %s', claim);
      ASSERT (pg_temp.candidate(p) ->> 'consumed')::boolean IS NOT TRUE
        AND (SELECT metadata ->> 'final_notified_at' FROM public.posts WHERE id = p) IS NULL,
        'R1 no notification marker is spent on a stale snapshot';
      claim := public.claim_legacy_notification_snapshot(
        p, work.attempt_started_at, pg_temp.content(p),
        jsonb_build_object('status', 'completed', 'authorized_platform_post_ids', '[]'::jsonb,
                           'detached_results', public.tiktok_detached_results(p)),
        work.candidate_id, interval '3 minutes', work.claim_id);
    END IF;
  END LOOP;
  ASSERT queued = 1, format('R1 the queue handed the rowless post out exactly once (%s)', queued);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE, format('R1 the claim succeeds: %s', claim);
  ASSERT claim ->> 'status' = 'completed', format('R1 the claim reports the real status: %s', claim);
  ASSERT claim -> 'authorized_platform_post_ids' = '[]'::jsonb, 'R1 there is no result row to authorize';
  ASSERT claim -> 'detached_results' = '[{"platform": "tiktok", "status": "success"}]'::jsonb,
    format('R1 N1 the claim names the detached destination by platform and status only: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R1 the parent is still completed AFTER the claim';
  ASSERT (pg_temp.candidate(p) ->> 'candidate_id')::uuid = before_candidate,
    'R1 the claim did not refresh the candidate';
  ASSERT (pg_temp.candidate(p) ->> 'consumed')::boolean IS TRUE, 'R1 the candidate is consumed';

  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'already_notified',
    format('R1 the second claim is refused: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R1 the refused claim reversed nothing';

  -- The snapshot the consumer reads before it claims.
  ASSERT public.tiktok_detached_results(p) = '[{"platform": "tiktok", "status": "success"}]'::jsonb,
    'R1 the pre-claim snapshot names the same destination';
END $$;

-- ---------------------------------------------------------------------------
-- R2: the worker closed the fan-out while the row was still pending.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r2');
  p uuid;
  row_id uuid;
  result jsonb;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r2');
  row_id := pg_temp.record(p, tt, 'r2-publish', ARRAY[tt]);
  result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[row_id], ARRAY[]::uuid[]);
  ASSERT result ->> 'closed' = 'true' AND result ->> 'ready' = 'false',
    format('R2 the worker closed the scope with the row pending: %s', result);
  ASSERT pg_temp.candidate(p) ->> 'fanout_closed' = 'true' AND pg_temp.candidate(p) ->> 'ready' = 'false',
    'R2 the stored candidate is closed but waiting';

  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r2-publish', 'tt-r2', 'success');
  ASSERT result #>> '{parent,closed}' = 'true',
    format('R2 a closed-but-waiting scope is closed from the receipt: %s', result);
  ASSERT pg_temp.status(p) = 'completed', 'R2 the parent is completed';

  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'completed',
    format('R2 the claim succeeds with the real status: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R2 the parent is still completed AFTER the claim';
END $$;

-- A waiting scope is never widened: not by a destination that would need a
-- new row, and not by a row the worker never froze.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r2b');
  other uuid := pg_temp.account('tiktok', 'tt-r2b-other');
  p uuid;
  row_id uuid;
  result jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt, other], 'r2b');
  row_id := pg_temp.record(p, tt, 'r2b-publish', ARRAY[tt, other]);
  -- `other` is a live account that never got a row; the scope is already closed.
  UPDATE public.posts
     SET metadata = jsonb_set(metadata, '{legacy_notification_candidate}',
           (metadata -> 'legacy_notification_candidate') || jsonb_build_object(
             'fanout_closed', true, 'ready', false, 'exact_platform_post_ids', to_jsonb(ARRAY[row_id])))
   WHERE id = p;
  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r2b-publish', 'tt-r2b', 'success');
  ASSERT result #>> '{parent,closed}' = 'false' AND result #>> '{parent,reason}' = 'fanout_scope_widened',
    format('R2 closing a waiting scope never adds a row to it: %s', result);
  ASSERT result #>> '{parent,retryable}' = 'false', 'R2 the widening refusal is not retried';
  ASSERT pg_temp.status(p) = 'processing', 'R2 nothing was closed';
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p AND social_account_id = other),
    'R2 no row was invented for the sibling';
END $$;

DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r2d');
  fb uuid := pg_temp.account('facebook', 'fb-r2d');
  p uuid;
  tt_row uuid;
  fb_row uuid;
  result jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt, fb], 'r2d');
  tt_row := pg_temp.record(p, tt, 'r2d-publish', ARRAY[tt, fb]);
  fb_row := (public.partner_settle_platform_post(NULL, p, fb, 'facebook', 'failed', NULL, NULL, 'provider refused', '{}'::jsonb) ->> 'platform_post_id')::uuid;
  result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[tt_row, fb_row], ARRAY[]::uuid[]);
  ASSERT result ->> 'closed' = 'true' AND result ->> 'ready' = 'false', format('R2 the worker closed the scope: %s', result);
  -- A second row for a destination of the scope appears after the freeze.
  INSERT INTO public.platform_posts (post_id, social_account_id, platform, status)
  VALUES (p, fb, 'facebook', 'failed');
  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r2d-publish', 'tt-r2d', 'success');
  ASSERT result #>> '{parent,reason}' = 'fanout_scope_widened',
    format('R2 a row the worker never froze is a widening: %s', result);
  ASSERT pg_temp.status(p) = 'processing', 'R2 nothing was closed';
END $$;

DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r2c');
  p uuid;
  row_id uuid;
  result jsonb;
  consumed jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r2c');
  row_id := pg_temp.record(p, tt, 'r2c-publish', ARRAY[tt]);
  result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[row_id], ARRAY[]::uuid[]);
  UPDATE public.posts
     SET metadata = jsonb_set(metadata, '{legacy_notification_candidate,consumed}', 'true'::jsonb)
   WHERE id = p;
  consumed := pg_temp.candidate(p);
  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r2c-publish', 'tt-r2c', 'success');
  ASSERT result #>> '{parent,reason}' = 'candidate_already_consumed',
    format('R2 a consumed claim is refused before any write: %s', result);
  ASSERT pg_temp.candidate(p) = consumed AND pg_temp.status(p) = 'processing',
    'R2 a consumed claim is never rewritten';
END $$;

-- ---------------------------------------------------------------------------
-- R3: terminal receipts the sweep keeps retrying.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r3');
  p uuid;
  result jsonb;
  swept jsonb;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r3');
  PERFORM pg_temp.record(p, tt, 'r3-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;

  -- An early webhook settles the receipt while the attempt may still be running.
  PERFORM pg_temp.quiet(interval '2 hours');
  result := public.settle_tiktok_attempt_receipt(p, 'r3-publish', 'tt-r3', 'success');
  ASSERT result #>> '{parent,reason}' = 'attempt_may_still_be_running' AND result #>> '{parent,retryable}' = 'true',
    format('R3 the close waits for the quiet window: %s', result);
  ASSERT (SELECT outcome FROM public.tiktok_publish_attempt_receipts WHERE post_id = p) = 'success',
    'R3 the receipt is already terminal';
  ASSERT pg_temp.status(p) = 'processing', 'R3 the parent is still waiting';

  -- Inside the quiet window the sweep retries and still waits, silently.
  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT pg_temp.status(p) = 'processing', 'R3 the sweep does not close a post whose attempt may still be running';

  PERFORM pg_temp.quiet(interval '150 seconds');
  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT (swept ->> 'receipts_closed')::int >= 1, format('R3 the sweep closes the parent after quiescence: %s', swept);
  ASSERT pg_temp.status(p) = 'completed', 'R3 the parent is completed';
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.platform_posts WHERE post_id = p AND error_message ILIKE '%Safe to retry%'
  ), 'R3 the sweep wrote no retry offer for a post that may have been published';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'completed',
    format('R3 the swept post is claimed with its real status: %s', claim);
END $$;

-- A live settlement won before the disconnect; the account is deleted after.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r3b');
  p uuid;
  row_id uuid;
  swept jsonb;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r3b');
  row_id := pg_temp.record(p, tt, 'r3b-publish', ARRAY[tt]);
  UPDATE public.platform_posts SET status = 'success', platform_post_id = 'r3b-video' WHERE id = row_id;
  ASSERT (SELECT outcome FROM public.tiktok_publish_attempt_receipts WHERE post_id = p) = 'success',
    'R3 the live settlement moved the receipt to its terminal outcome';
  ASSERT pg_temp.status(p) = 'processing', 'R3 nothing closed the parent yet';
  DELETE FROM public.social_accounts WHERE id = tt;

  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT (swept ->> 'receipts_closed')::int >= 1, format('R3 the sweep closes the post the live settlement left open: %s', swept);
  ASSERT pg_temp.status(p) = 'completed', 'R3 the parent is completed';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'completed',
    format('R3 the claim succeeds: %s', claim);
END $$;

-- ---------------------------------------------------------------------------
-- R4: a COMPLETED post with an unknown sibling is never reversed, and the
-- real queue reaches the claim.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r4');
  fb uuid := pg_temp.account('facebook', 'fb-r4');
  p uuid;
  result jsonb;
  work record;
  claim jsonb;
  before_candidate uuid;
  queued integer := 0;
BEGIN
  p := pg_temp.post(ARRAY[tt, fb], 'r4');
  PERFORM pg_temp.record(p, tt, 'r4-publish', ARRAY[tt, fb]);
  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r4-publish', 'tt-r4', 'success');
  ASSERT result #>> '{parent,closed}' = 'true', format('R4 the close succeeds: %s', result);
  ASSERT pg_temp.status(p) = 'completed', 'R4 the parent is completed from the receipt';
  ASSERT (SELECT response_data ->> 'publish_outcome' FROM public.platform_posts
           WHERE post_id = p AND social_account_id = fb) = 'uncertain',
    'R4 the unknown sibling is closed as uncertain, not retried';
  before_candidate := (pg_temp.candidate(p) ->> 'candidate_id')::uuid;

  -- The actual queue: it dispatches this candidate as a notification-only run.
  FOR work IN SELECT * FROM public.claim_post_completion_work(200, interval '3 minutes') LOOP
    IF work.post_id = p THEN
      queued := queued + 1;
      ASSERT work.kind = 'notification_only', format('R4 the queue dispatches a notification-only run: %s', work.kind);
      ASSERT work.candidate_id = before_candidate, 'R4 the queue binds the prepared candidate';
      claim := public.claim_legacy_notification_candidate(
        p, work.attempt_started_at, pg_temp.content(p), work.candidate_id, interval '3 minutes', work.claim_id);
    END IF;
  END LOOP;
  ASSERT queued = 1, format('R4 the queue handed the post out exactly once (%s)', queued);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE, format('R4 the queued claim succeeds: %s', claim);
  ASSERT claim ->> 'status' = 'completed', format('R4 the claim reports completed, not failed: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R4 the parent is STILL completed after the claim';
  ASSERT (pg_temp.candidate(p) ->> 'candidate_id')::uuid = before_candidate, 'R4 the candidate was not refreshed';
  ASSERT claim -> 'detached_results' = '[{"platform": "tiktok", "status": "success"}]'::jsonb,
    'R4 the claim names the TikTok destination that succeeded';
  ASSERT (SELECT response_data ->> 'publish_outcome' FROM public.platform_posts
           WHERE post_id = p AND social_account_id = fb) = 'uncertain',
    'R4 the sibling is still uncertain';

  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE, 'R4 a second claim is refused';
  ASSERT pg_temp.status(p) = 'completed', 'R4 the refused claim reversed nothing';
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.claim_post_completion_work(200, interval '3 minutes') w WHERE w.post_id = p
  ), 'R4 a consumed candidate is never handed out again';
END $$;

-- ---------------------------------------------------------------------------
-- R9: the worker closed the fan-out READY, then the account was disconnected.
-- The frozen exact row vanished with the account; the receipt explains it.
-- ---------------------------------------------------------------------------
-- The same disconnect for a success and for a true failure: the receipt's outcome
-- is named as it is, and a failure is never turned into a success.
DO $$
DECLARE
  outcome text;
  tt uuid;
  p uuid;
  row_id uuid;
  result jsonb;
  claim jsonb;
  expected_status text;
BEGIN
  FOREACH outcome IN ARRAY ARRAY['success', 'failed'] LOOP
    expected_status := CASE outcome WHEN 'success' THEN 'completed' ELSE 'failed' END;
    tt := pg_temp.account('tiktok', 'tt-r9-' || outcome);
    p := pg_temp.post(ARRAY[tt], 'r9 ' || outcome);
    row_id := pg_temp.record(p, tt, 'r9-publish-' || outcome, ARRAY[tt]);
    UPDATE public.platform_posts
       SET status = outcome,
           platform_post_id = CASE outcome WHEN 'success' THEN 'r9-video' END,
           error_message = CASE outcome WHEN 'failed' THEN 'rejected' END
     WHERE id = row_id;
    result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[row_id], ARRAY[]::uuid[]);
    ASSERT (result ->> 'ready')::boolean IS TRUE AND result ->> 'status' = expected_status,
      format('R9 %s the worker closes the fan-out ready: %s', outcome, result);
    DELETE FROM public.social_accounts WHERE id = tt;
    ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p),
      format('R9 %s the frozen row went with the account', outcome);

    claim := pg_temp.claim_via_queue(p);
    ASSERT (claim ->> 'claimed')::boolean IS TRUE,
      format('R9 %s the claim succeeds instead of results_not_ready: %s', outcome, claim);
    ASSERT claim ->> 'status' = expected_status, format('R9 %s the claim reports the real status: %s', outcome, claim);
    ASSERT claim -> 'detached_results' = jsonb_build_array(jsonb_build_object('platform', 'tiktok', 'status', outcome)),
      format('R9 %s the receipt answers for the vanished row: %s', outcome, claim);
    ASSERT pg_temp.status(p) = expected_status, format('R9 %s the parent keeps its status AFTER the claim', outcome);
    ASSERT pg_temp.candidate(p) -> 'exact_platform_post_ids' = '[]'::jsonb,
      format('R9 %s the unconsumed scope no longer lists the vanished row', outcome);
    claim := pg_temp.claim(p);
    ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'already_notified',
      format('R9 %s the second claim is refused: %s', outcome, claim);
  END LOOP;
END $$;

-- A live sibling keeps its own row; only the TikTok destination is detached.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r9b');
  fb uuid := pg_temp.account('facebook', 'fb-r9b');
  p uuid;
  tt_row uuid;
  fb_row uuid;
  result jsonb;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt, fb], 'r9b');
  tt_row := pg_temp.record(p, tt, 'r9b-publish', ARRAY[tt, fb]);
  INSERT INTO public.platform_posts (id, post_id, social_account_id, platform, status, platform_post_id)
  VALUES (gen_random_uuid(), p, fb, 'facebook', 'success', 'r9b-fb') RETURNING id INTO fb_row;
  UPDATE public.platform_posts SET status = 'success', platform_post_id = 'r9b-video' WHERE id = tt_row;
  result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[tt_row, fb_row], ARRAY[]::uuid[]);
  ASSERT (result ->> 'ready')::boolean IS TRUE, format('R9b the worker closes the mixed fan-out ready: %s', result);
  DELETE FROM public.social_accounts WHERE id = tt;

  claim := pg_temp.claim_via_queue(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'completed', format('R9b the claim succeeds: %s', claim);
  ASSERT claim -> 'authorized_platform_post_ids' = to_jsonb(ARRAY[fb_row]),
    format('R9b only the live sibling is authorized: %s', claim);
  ASSERT claim -> 'detached_results' = '[{"platform": "tiktok", "status": "success"}]'::jsonb,
    format('R9b the detached destination is named: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R9b the parent stays completed';
END $$;

-- Without terminal evidence a vanished row is NOT excused.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r9c');
  p uuid;
  row_id uuid;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r9c');
  row_id := pg_temp.record(p, tt, 'r9c-publish', ARRAY[tt]);
  UPDATE public.platform_posts SET status = 'success', platform_post_id = 'r9c-video' WHERE id = row_id;
  PERFORM public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[row_id], ARRAY[]::uuid[]);
  DELETE FROM public.social_accounts WHERE id = tt;
  DELETE FROM public.tiktok_publish_attempt_receipts WHERE post_id = p;

  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'results_not_ready',
    format('R9c no receipt, no excuse: the vanished row still refuses: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R9c the refusal reversed nothing';
  ASSERT pg_temp.candidate(p) -> 'exact_platform_post_ids' = to_jsonb(ARRAY[row_id]),
    'R9c the frozen scope was not rewritten by a refused claim';
END $$;

-- ---------------------------------------------------------------------------
-- R5: what the receipt and the rows decide.
-- ---------------------------------------------------------------------------
-- A true failure.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r5a');
  p uuid;
  result jsonb;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r5a');
  PERFORM pg_temp.record(p, tt, 'r5a-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  result := public.settle_tiktok_attempt_receipt(p, 'r5a-publish', 'tt-r5a', 'failed');
  ASSERT result #>> '{parent,closed}' = 'true' AND pg_temp.status(p) = 'failed',
    format('R5 a failed receipt closes the parent as failed: %s', result);
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'failed',
    format('R5 the claim reports failed: %s', claim);
  ASSERT claim -> 'detached_results' = '[{"platform": "tiktok", "status": "failed"}]'::jsonb,
    'R5 the detached destination is reported as failed';
  ASSERT pg_temp.status(p) = 'failed', 'R5 the parent is still failed after the claim';
END $$;

-- A cancelled receipt is not a success.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r5b');
  p uuid;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r5b');
  PERFORM pg_temp.record(p, tt, 'r5b-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  PERFORM public.settle_tiktok_attempt_receipt(p, 'r5b-publish', 'tt-r5b', 'cancelled');
  ASSERT pg_temp.status(p) = 'failed', 'R5 a cancelled receipt does not publish the post';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'failed'
    AND claim -> 'detached_results' = '[{"platform": "tiktok", "status": "failed"}]'::jsonb,
    format('R5 the cancelled receipt is reported as failed: %s', claim);
END $$;

-- Mixed: a LIVE sibling and the detached TikTok destination.
DO $$
DECLARE
  tt uuid;
  fb uuid;
  p uuid;
  result jsonb;
  claim jsonb;
  mode text;
  expected_status text;
BEGIN
  FOREACH mode IN ARRAY ARRAY['fb_success_tt_failed', 'fb_failed_tt_success', 'fb_failed_tt_failed'] LOOP
    tt := pg_temp.account('tiktok', 'tt-r5c-' || mode);
    fb := pg_temp.account('facebook', 'fb-r5c-' || mode);
    p := pg_temp.post(ARRAY[tt, fb], 'r5c-' || mode);
    PERFORM pg_temp.record(p, tt, 'r5c-' || mode, ARRAY[tt, fb]);
    PERFORM public.partner_settle_platform_post(
      NULL, p, fb, 'facebook',
      CASE WHEN mode LIKE 'fb_success%' THEN 'success' ELSE 'failed' END,
      CASE WHEN mode LIKE 'fb_success%' THEN 'fb-video' END,
      CASE WHEN mode LIKE 'fb_success%' THEN 'https://facebook.example/live' END,
      CASE WHEN mode LIKE 'fb_failed%' THEN 'provider refused' END,
      '{}'::jsonb);
    DELETE FROM public.social_accounts WHERE id = tt;
    result := public.settle_tiktok_attempt_receipt(p, 'r5c-' || mode, 'tt-r5c-' || mode,
      CASE WHEN mode LIKE '%tt_success' THEN 'success' ELSE 'failed' END);
    ASSERT result #>> '{parent,closed}' = 'true', format('R5 %s the close succeeds: %s', mode, result);
    expected_status := CASE WHEN mode = 'fb_failed_tt_failed' THEN 'failed' ELSE 'completed' END;
    ASSERT pg_temp.status(p) = expected_status,
      format('R5 %s the parent is %s (got %s)', mode, expected_status, pg_temp.status(p));
    claim := pg_temp.claim(p);
    ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = expected_status,
      format('R5 %s the claim keeps the status (%s)', mode, claim);
    ASSERT pg_temp.status(p) = expected_status, format('R5 %s the parent is not reversed by the claim', mode);
    ASSERT claim -> 'detached_results' =
      jsonb_build_array(jsonb_build_object('platform', 'tiktok',
        'status', CASE WHEN mode LIKE '%tt_success' THEN 'success' ELSE 'failed' END)),
      format('R5 %s the detached destination is summarised (%s)', mode, claim);
    ASSERT jsonb_array_length(claim -> 'authorized_platform_post_ids') = 1,
      format('R5 %s the live row is authorized as before', mode);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- R6: edited, cancelled and superseded posts stay where they were.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r6a');
  p uuid;
  result jsonb;
  swept jsonb;
  claim jsonb;
BEGIN
  -- Edited BEFORE the receipt settles: the evidence of the old content closes nothing.
  p := pg_temp.post(ARRAY[tt], 'r6a');
  PERFORM pg_temp.record(p, tt, 'r6a-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  UPDATE public.posts SET caption = 'r6a edited' WHERE id = p;
  result := public.settle_tiktok_attempt_receipt(p, 'r6a-publish', 'tt-r6a', 'success');
  ASSERT result #>> '{parent,reason}' = 'content_changed', format('R6 an edited post is not closed: %s', result);
  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT pg_temp.status(p) = 'processing', 'R6 the sweep leaves the edited post alone';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'status_not_terminal',
    format('R6 the edited post cannot be claimed: %s', claim);
END $$;

DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r6b');
  p uuid;
  claim jsonb;
BEGIN
  -- Edited AFTER the close: the claim is refused and the parent is not reversed.
  p := pg_temp.post(ARRAY[tt], 'r6b');
  PERFORM pg_temp.record(p, tt, 'r6b-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  PERFORM public.settle_tiktok_attempt_receipt(p, 'r6b-publish', 'tt-r6b', 'success');
  ASSERT pg_temp.status(p) = 'completed';
  UPDATE public.posts SET caption = 'r6b edited later' WHERE id = p;
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE, format('R6 an edit after the close refuses the claim: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R6 the refused claim did not reverse the parent';
END $$;

DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r6c');
  p uuid;
  result jsonb;
  claim jsonb;
BEGIN
  -- Cancelled: the user took the post back before the receipt arrived.
  p := pg_temp.post(ARRAY[tt], 'r6c');
  PERFORM pg_temp.record(p, tt, 'r6c-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  UPDATE public.posts SET status = 'pending', processing_started_at = NULL WHERE id = p;
  result := public.settle_tiktok_attempt_receipt(p, 'r6c-publish', 'tt-r6c', 'success');
  ASSERT result #>> '{parent,reason}' = 'parent_not_processing', format('R6 a cancelled post is not closed: %s', result);
  ASSERT pg_temp.status(p) = 'pending', 'R6 the cancelled post stays cancelled';
  ASSERT public.tiktok_detached_results(p) = '[]'::jsonb, 'R6 a post without a candidate has no detached destination';
END $$;

DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r6d');
  p uuid;
  result jsonb;
  claim jsonb;
BEGIN
  -- Superseded: a newer attempt owns the parent.
  p := pg_temp.post(ARRAY[tt], 'r6d');
  PERFORM pg_temp.record(p, tt, 'r6d-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  UPDATE public.posts SET processing_started_at = now() WHERE id = p;
  result := public.settle_tiktok_attempt_receipt(p, 'r6d-publish', 'tt-r6d', 'success');
  ASSERT result #>> '{parent,reason}' = 'receipt_not_current_attempt', format('R6 an old attempt does not close the new one: %s', result);
  ASSERT pg_temp.status(p) = 'processing', 'R6 the superseding attempt keeps the parent';
  ASSERT NOT EXISTS (SELECT 1 FROM public.tiktok_receipt_evidence(p, pg_temp.started(p))),
    'R6 the old receipt is not evidence for the new attempt';
END $$;

-- ---------------------------------------------------------------------------
-- R7: two disconnected destinations cannot be told apart, so none is guessed.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t1 uuid := pg_temp.account('tiktok', 'tt-r7-1');
  t2 uuid := pg_temp.account('tiktok', 'tt-r7-2');
  p uuid;
  result jsonb;
  swept jsonb;
  logs_before integer;
BEGIN
  p := pg_temp.post(ARRAY[t1, t2], 'r7');
  PERFORM pg_temp.record(p, t1, 'r7-publish', ARRAY[t1, t2]);
  DELETE FROM public.social_accounts WHERE id IN (t1, t2);
  result := public.settle_tiktok_attempt_receipt(p, 'r7-publish', 'tt-r7-1', 'success');
  ASSERT result #>> '{parent,reason}' = 'receipt_destination_ambiguous', format('R7 the destination is ambiguous: %s', result);
  ASSERT pg_temp.status(p) = 'processing', 'R7 the parent is not guessed closed';
  ASSERT public.tiktok_detached_results(p) = '[]'::jsonb, 'R7 an ambiguous scope names no destination';

  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT pg_temp.status(p) = 'processing', 'R7 the sweep does not close it either';
  ASSERT (SELECT count(*) FROM public.system_logs
           WHERE source = 'sweep_stale_processing_posts' AND metadata ->> 'post_id' = p::text
             AND metadata ->> 'reason' = 'receipt_destination_ambiguous') = 1,
    'R7 the refusal an operator needs is logged';
  logs_before := (SELECT count(*) FROM public.system_logs WHERE source = 'sweep_stale_processing_posts');
  swept := public.sweep_stale_processing_posts(interval '20 minutes');
  ASSERT (SELECT count(*) FROM public.system_logs WHERE source = 'sweep_stale_processing_posts') = logs_before,
    'R7 a refusal that repeats is one log row a day, not one a minute';
  ASSERT NOT EXISTS (SELECT 1 FROM public.platform_posts WHERE post_id = p),
    'R7 no row was invented for either destination';
END $$;

-- ---------------------------------------------------------------------------
-- R8: the evidence is never believed on its own.
-- ---------------------------------------------------------------------------
-- A tampered scope: an extra target with no row and no receipt.
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r8a');
  p uuid;
  claim jsonb;
BEGIN
  p := pg_temp.post(ARRAY[tt], 'r8a');
  PERFORM pg_temp.record(p, tt, 'r8a-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  PERFORM public.settle_tiktok_attempt_receipt(p, 'r8a-publish', 'tt-r8a', 'success');
  ASSERT pg_temp.status(p) = 'completed';
  UPDATE public.posts
     SET metadata = jsonb_set(metadata, '{legacy_notification_candidate,target_account_ids}',
           (metadata #> '{legacy_notification_candidate,target_account_ids}') || to_jsonb(gen_random_uuid()))
   WHERE id = p;
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'results_not_ready',
    format('R8 a scope with a second unexplained destination is not claimed: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R8 the refused revalidation reversed nothing';
  ASSERT public.tiktok_detached_results(p) = '[]'::jsonb, 'R8 the tampered scope names no detached destination';
END $$;

-- A tampered scope that names ANOTHER owner's account as the vanished destination:
-- an account that exists but is not the post owner's is never "gone".
DO $$
DECLARE
  tt uuid := pg_temp.account('tiktok', 'tt-r8d');
  foreign_account uuid := gen_random_uuid();
  p uuid;
  claim jsonb;
BEGIN
  INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, platform_username, access_token, is_active)
  VALUES (foreign_account, '7f7f7f7f-2222-4222-8222-7f7f7f7f7f7f', 'tiktok', 'tt-r8d', 'tt-r8d', 'tok-foreign', true);
  p := pg_temp.post(ARRAY[tt], 'r8d');
  PERFORM pg_temp.record(p, tt, 'r8d-publish', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  PERFORM public.settle_tiktok_attempt_receipt(p, 'r8d-publish', 'tt-r8d', 'success');
  ASSERT pg_temp.status(p) = 'completed';
  UPDATE public.posts
     SET metadata = jsonb_set(metadata, '{legacy_notification_candidate,target_account_ids}', to_jsonb(ARRAY[foreign_account]))
   WHERE id = p;
  ASSERT public.tiktok_detached_results(p) = '[]'::jsonb,
    'R8 a foreign account id is not explained away as a disconnected destination';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS NOT TRUE AND claim ->> 'reason' = 'results_not_ready',
    format('R8 a scope naming another owner''s account is not claimed: %s', claim);
  ASSERT pg_temp.status(p) = 'completed', 'R8 the refused revalidation reversed nothing';
END $$;

-- A stray receipt cannot revive a post whose every target already has its row.
DO $$
DECLARE
  fb uuid := pg_temp.account('facebook', 'fb-r8b');
  p uuid;
  claim jsonb;
  row_id uuid;
BEGIN
  p := pg_temp.post(ARRAY[fb], 'r8b');
  INSERT INTO public.tiktok_publish_attempt_receipts (post_id, publish_id, account_fingerprint, attempt_started_at, outcome)
  VALUES (p, 'r8b-stray', public.tiktok_attempt_account_fingerprint('someone', p), pg_temp.started(p), 'success');
  row_id := (public.partner_settle_platform_post(NULL, p, fb, 'facebook', 'failed', NULL, NULL, 'provider refused', '{}'::jsonb) ->> 'platform_post_id')::uuid;
  PERFORM public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[row_id], ARRAY[]::uuid[]);
  ASSERT pg_temp.status(p) = 'failed', 'R8 the closed post is failed';
  claim := pg_temp.claim(p);
  ASSERT (claim ->> 'claimed')::boolean IS TRUE AND claim ->> 'status' = 'failed',
    format('R8 a stray receipt does not revive the parent: %s', claim);
  ASSERT claim -> 'detached_results' = '[]'::jsonb, 'R8 a covered scope has no detached destination';
  ASSERT pg_temp.status(p) = 'failed', 'R8 the parent is still failed';
END $$;

-- A legacy post keeps the strict readiness: an empty result scope is refused.
DO $$
DECLARE
  fb uuid := pg_temp.account('facebook', 'fb-r8c');
  p uuid;
  result jsonb;
BEGIN
  p := pg_temp.post(ARRAY[fb], 'r8c');
  result := public.close_post_fanout(p, pg_temp.started(p), pg_temp.content(p), ARRAY[]::uuid[], ARRAY[]::uuid[]);
  ASSERT result ->> 'closed' = 'false' AND result ->> 'error' = 'result_scope_mismatch',
    format('R8 an empty scope with no receipt is still refused: %s', result);
  ASSERT pg_temp.status(p) = 'processing', 'R8 the refusal changed nothing';
END $$;

-- ---------------------------------------------------------------------------
-- E1-E4: the saved-event claim.
-- ---------------------------------------------------------------------------
-- Receipts and events are written directly: the claim reads only them.
CREATE OR REPLACE FUNCTION pg_temp.saved_event(
  p_publish text, p_identity text, p_receipt_identity text, p_event text DEFAULT 'post.publish.complete',
  p_outcome text DEFAULT 'pending'
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_post uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption)
  VALUES (v_post, '7f7f7f7f-2222-4222-8222-7f7f7f7f7f7f', ARRAY['tiktok'], 'processing', now() - interval '60 minutes', p_publish);
  INSERT INTO public.tiktok_publish_attempt_receipts (post_id, publish_id, account_fingerprint, attempt_started_at, outcome)
  VALUES (v_post, p_publish, public.tiktok_attempt_account_fingerprint(p_receipt_identity, v_post),
          now() - interval '60 minutes', p_outcome);
  INSERT INTO public.tiktok_webhook_events (event, user_openid, publish_id, create_time)
  VALUES (p_event, p_identity, p_publish, 1000);
END $$;

DO $$
DECLARE
  n integer;
  claimed text[];
BEGIN
  PERFORM pg_temp.bucket(0);
  -- E1: five events of ANOTHER identity sort ahead of one valid confirmation.
  FOR n IN 1..5 LOOP
    PERFORM pg_temp.saved_event('e1-a' || n, 'attacker', 'owner');
  END LOOP;
  PERFORM pg_temp.saved_event('e1-valid', 'owner', 'owner');
  SELECT array_agg(publish_id ORDER BY publish_id) INTO claimed FROM public.claim_tiktok_publish_receipt_events(5);
  ASSERT claimed = ARRAY['e1-valid'], format('E1 the valid confirmation is claimed first, not starved (%s)', claimed);
  SELECT array_agg(publish_id ORDER BY publish_id) INTO claimed FROM public.claim_tiktok_publish_receipt_events(5);
  ASSERT claimed = ARRAY['e1-valid'], 'E1 the answer is stable while the evidence is unchanged';
END $$;

DO $$
DECLARE
  claimed text[];
BEGIN
  -- E3: an event that contradicts a terminal receipt is never applied, so it
  -- holds no slot; one that agrees with it does.
  PERFORM pg_temp.saved_event('e3-conflict', 'owner', 'owner', 'post.publish.failed', 'success');
  PERFORM pg_temp.saved_event('e3-agree', 'owner', 'owner', 'post.publish.complete', 'success');
  PERFORM pg_temp.saved_event('e3-failed-agree', 'owner', 'owner', 'post.publish.failed', 'failed');
  -- E4: two receipts for one publish id are ambiguous and never claimed.
  PERFORM pg_temp.saved_event('e4-twice', 'owner', 'owner');
  INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption)
  VALUES ('7f000001-0000-4000-8000-000000000001', '7f7f7f7f-2222-4222-8222-7f7f7f7f7f7f', ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'e4');
  INSERT INTO public.tiktok_publish_attempt_receipts (post_id, publish_id, account_fingerprint, attempt_started_at, outcome)
  VALUES ('7f000001-0000-4000-8000-000000000001', 'e4-twice',
          public.tiktok_attempt_account_fingerprint('owner', '7f000001-0000-4000-8000-000000000001'),
          now() - interval '60 minutes', 'pending');
  -- An applied event, an unknown event type and a missing identity never count.
  PERFORM pg_temp.saved_event('e3-applied', 'owner', 'owner');
  UPDATE public.tiktok_webhook_events SET applied_at = now() WHERE publish_id = 'e3-applied';
  PERFORM pg_temp.saved_event('e3-other-event', 'owner', 'owner', 'video.upload.failed');

  SELECT array_agg(publish_id ORDER BY publish_id) INTO claimed FROM public.claim_tiktok_publish_receipt_events(20);
  ASSERT claimed @> ARRAY['e3-agree', 'e3-failed-agree', 'e1-valid'], format('E3 agreeing evidence is claimable (%s)', claimed);
  ASSERT NOT (claimed && ARRAY['e3-conflict', 'e4-twice', 'e3-applied', 'e3-other-event']),
    format('E3 E4 evidence that can never apply holds no slot (%s)', claimed);
END $$;

-- E2: eligible publish ids that stay blocked are revisited in turn.
DO $$
DECLARE
  n integer;
  bucket_no bigint;
  seen text[] := ARRAY[]::text[];
  page text[];
  first_page text[];
  total integer;
BEGIN
  DELETE FROM public.tiktok_webhook_events;
  DELETE FROM public.tiktok_publish_attempt_receipts;
  FOR n IN 1..12 LOOP
    PERFORM pg_temp.saved_event('e2-' || lpad(n::text, 2, '0'), 'owner', 'owner');
  END LOOP;
  total := 12;
  FOR bucket_no IN 0..2 LOOP
    PERFORM pg_temp.bucket(bucket_no);
    SELECT array_agg(publish_id ORDER BY publish_id) INTO page FROM public.claim_tiktok_publish_receipt_events(5);
    ASSERT cardinality(page) <= 5, format('E2 the window is bounded (%s)', page);
    IF bucket_no = 0 THEN first_page := page; END IF;
    ASSERT bucket_no = 0 OR page IS DISTINCT FROM first_page,
      format('E2 bucket %s is not the same first five again (%s)', bucket_no, page);
    seen := seen || page;
  END LOOP;
  ASSERT (SELECT count(DISTINCT x) FROM unnest(seen) x) = total,
    format('E2 every eligible publish id is visited within ceil(12/5) = 3 passes (saw %s)', seen);
END $$;

-- ---------------------------------------------------------------------------
-- F1: the sweep's receipt window rotates.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n integer;
  tt uuid := pg_temp.account('tiktok', 'tt-f1');
  -- Sorts after every refusing post, so a plain ORDER BY ... LIMIT 20 window
  -- would never reach it.
  good uuid := 'ffffffff-0000-4000-8000-0000000000f1';
  total integer;
  bucket_no bigint;
  swept jsonb;
  closed_at bigint := NULL;
BEGIN
  DELETE FROM public.tiktok_webhook_events;
  -- Twenty-five posts whose receipts are terminal and rowless but whose close
  -- is refused for good (no candidate), then ONE closable post.
  FOR n IN 1..25 LOOP
    INSERT INTO public.posts (id, user_id, platforms, status, processing_started_at, caption)
    VALUES (('7f0000f1-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid,
            '7e7e7e7e-1111-4111-8111-7e7e7e7e7e7e', ARRAY['tiktok'], 'processing', now() - interval '60 minutes', 'f1-' || n);
    INSERT INTO public.tiktok_publish_attempt_receipts (post_id, publish_id, account_fingerprint, attempt_started_at, outcome)
    VALUES (('7f0000f1-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'f1-refused-' || n,
            public.tiktok_attempt_account_fingerprint('nobody', ('7f0000f1-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid),
            now() - interval '60 minutes', 'success');
  END LOOP;
  PERFORM pg_temp.post(ARRAY[tt], 'f1 closable', interval '60 minutes', good);
  PERFORM pg_temp.record(good, tt, 'f1-good', ARRAY[tt]);
  DELETE FROM public.social_accounts WHERE id = tt;
  UPDATE public.tiktok_publish_attempt_receipts SET outcome = 'success' WHERE publish_id = 'f1-good';

  -- The sweep's own population: every processing post with a terminal, rowless receipt.
  SELECT count(*) INTO total FROM public.posts p
   WHERE p.status = 'processing'
     AND EXISTS (SELECT 1 FROM public.tiktok_receipt_evidence(p.id, p.processing_started_at));
  ASSERT total >= 26, format('F1 the population is at least the 25 refusing posts plus the closable one (%s)', total);

  FOR bucket_no IN 0..((total - 1) / 20) LOOP
    PERFORM pg_temp.bucket(bucket_no);
    swept := public.sweep_stale_processing_posts(interval '20 minutes');
    ASSERT (swept ->> 'receipts_closed')::int + (swept ->> 'receipts_refused')::int <= 20,
      format('F1 a pass visits at most the window (%s)', swept);
    IF pg_temp.status(good) = 'completed' AND closed_at IS NULL THEN closed_at := bucket_no; END IF;
    IF bucket_no = 0 THEN
      ASSERT pg_temp.status(good) = 'processing',
        'F1 the first window does not reach the last post: a plain LIMIT would stay stuck at this point';
    END IF;
  END LOOP;
  ASSERT closed_at = (total - 1) / 20,
    format('F1 the closable post is closed by the pass whose window reaches it (pass %s of %s)', closed_at, (total - 1) / 20);
END $$;

-- ---------------------------------------------------------------------------
-- G: the grant surface and the function shape of what this migration added.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_sig text;
  v_bad text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.tiktok_receipt_rotation_bucket()',
    'public.tiktok_receipt_evidence(uuid,timestamptz)',
    'public.tiktok_detached_receipt(uuid,timestamptz,uuid[],uuid[])',
    'public.tiktok_detached_results(uuid)',
    'public.refresh_legacy_notification_candidate(uuid,timestamptz,jsonb)',
    'public.close_post_fanout(uuid,timestamptz,jsonb,uuid[],uuid[])',
    'public.claim_legacy_notification_candidate(uuid,timestamptz,jsonb,uuid,interval,uuid)',
    'public.claim_legacy_notification_snapshot(uuid,timestamptz,jsonb,jsonb,uuid,interval,uuid)',
    'public.close_tiktok_attempt_receipt_parent(uuid,text)',
    'public.sweep_stale_processing_posts(interval)',
    'public.claim_tiktok_publish_receipt_events(integer)'
  ] LOOP
    ASSERT has_function_privilege('service_role', v_sig, 'EXECUTE'), format('G1 service_role may execute %s', v_sig);
    ASSERT NOT has_function_privilege('anon', v_sig, 'EXECUTE')
       AND NOT has_function_privilege('authenticated', v_sig, 'EXECUTE'),
      format('G2 no browser role may execute %s', v_sig);
  END LOOP;

  SELECT string_agg(p.proname, ', ') INTO v_bad
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN ('tiktok_receipt_evidence', 'tiktok_detached_receipt', 'tiktok_detached_results', 'refresh_legacy_notification_candidate', 'claim_legacy_notification_snapshot')
     AND (NOT p.prosecdef OR p.proconfig IS NULL OR NOT (p.proconfig::text LIKE '%search_path=public, pg_temp%'));
  ASSERT v_bad IS NULL, format('G4 the receipt readers are SECURITY DEFINER with a pinned search_path (%s)', v_bad);
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'tiktok_receipt_rotation_bucket'
       AND NOT p.prosecdef AND p.proconfig::text LIKE '%search_path=public, pg_temp%'
  ), 'G4 the rotation clock is not SECURITY DEFINER and pins its search_path';
END $$;

ROLLBACK;
\echo '=== tiktok_receipt_revalidation: ALL CHECKS PASSED ==='
