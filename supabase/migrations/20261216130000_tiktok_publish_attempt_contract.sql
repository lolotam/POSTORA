-- TikTok direct post: the admission and settlement CONTRACT of a durable
-- publish attempt.
--
-- WHY A SECOND FILE. 20261216120000 created the attempt row and its settler.
-- Three defects survived in that contract and are closed here:
--
--   1. ADMISSION WAS SELF-REFERENTIAL. record_tiktok_publish_attempt hashed
--      the content it found under the parent lock and stored that hash, so the
--      hash proved nothing: whatever the post looked like at record time was
--      by definition the content of the attempt. The worker now passes the
--      snapshot (or its canonical digest) it read BEFORE video/init, and the
--      function compares it under the parent lock. An attempt whose content,
--      ordered media, normalised platform settings or target scope moved is
--      refused before the first byte.
--   2. THE BINDING DID NOT FENCE THE STATUS QUERY, AND THE SETTLEMENT COULD
--      ROLL A FAILED PARENT BACK. The claim read a row whose account had been
--      re-bound to another TikTok identity, and a same-timestamp parent that
--      was already `failed` could be rolled up to `completed` by late
--      evidence. Both are refused now.
--   3. THE REVIEW FLOW HAD NO ATOMIC SUBMISSION + ATTEMPT WRITE, AND THE
--      ORPHAN SETTLE DID NOT CHECK WHICH SUBMISSION IT WAS SETTLING. Both are
--      added here (D3).
--
-- Plus the two decisions that needed SQL of their own: the fan-out a worker
-- never closed (D7) and the saved-event work that must stay reachable after
-- the polling cutoff (D2c).
--
-- Design decisions are binding and recorded in
-- docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
-- §12 (Codex Astra debate round).
--
-- ADDITIVE ONLY. No table, policy or row is changed. Every function is
-- SECURITY DEFINER with a controlled search_path, revoked from PUBLIC / anon /
-- authenticated and granted to service_role only (ARCHITECTURE §23): the
-- service role bypasses RLS, so every ownership, attempt and lease check lives
-- here and never in the caller.
--
-- Nothing calls these functions until the producer (PR B) deploys, so applying
-- this file changes no behaviour.

-- ---------------------------------------------------------------------------
-- 0. The signatures that change.
--
-- A plpgsql function cannot change its argument list in place, and a new
-- function with defaulted parameters would make every old call ambiguous. The
-- functions of 20261216120000 are therefore dropped and recreated with the
-- same leading parameters plus the new ones. Nothing in the database depends
-- on them yet (the settler is dormant), so the drop removes no dependency.
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb);
DROP FUNCTION IF EXISTS public.claim_tiktok_publish_checks(integer, interval);
DROP FUNCTION IF EXISTS public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text);
DROP FUNCTION IF EXISTS public.stop_tiktok_publish_polling(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb);
DROP FUNCTION IF EXISTS public.settle_tiktok_orphan_publish(uuid, uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.reserve_tiktok_status_query(uuid, integer);

-- ---------------------------------------------------------------------------
-- 1. How long after an attempt started its own worker may still write a row.
--
-- The fan-out recovery (section 7) may only close a scope once the worker of
-- the attempt cannot extend it any more. 150 seconds is WORKER_LIFETIME_MS in
-- supabase/functions/process-post/deferredPublish.ts, and the two have to move
-- together. It is a separate function from the YouTube one on purpose: the two
-- recoveries are independent and must not drift into each other.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_publish_attempt_quiet_after()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT interval '150 seconds';
$$;

COMMENT ON FUNCTION public.tiktok_publish_attempt_quiet_after() IS
  'How long after a post attempt started its own worker may still write a '
  'result row. Mirrors WORKER_LIFETIME_MS in the process-post edge function.';

REVOKE ALL ON FUNCTION public.tiktok_publish_attempt_quiet_after()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_publish_attempt_quiet_after()
  TO service_role;

-- ---------------------------------------------------------------------------
-- 1b. The canonical content of a post.
--
-- ONE definition, used by the admission, the settlement and the fan-out
-- recovery. It is the shape close_post_fanout builds, so the digest stored on
-- the attempt is the digest the closure itself compares. JSON arrays keep
-- their order, so reordering media changes the digest; the metadata is
-- normalised the same way on both sides of every comparison.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_publish_canonical_content(p_post public.posts)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'user_id', p_post.user_id,
    'caption', p_post.caption,
    'media_file_ids', p_post.media_file_ids,
    'metadata', public.normalize_threads_internal_metadata(p_post.metadata),
    'platforms', p_post.platforms,
    'scheduled_at', p_post.scheduled_at,
    'publish_requested_at', p_post.publish_requested_at,
    'source', p_post.source
  );
$$;

COMMENT ON FUNCTION public.tiktok_publish_canonical_content(public.posts) IS
  'The canonical content shape of a post, the one close_post_fanout builds. '
  'The durable TikTok attempt stores only its md5.';

REVOKE ALL ON FUNCTION public.tiktok_publish_canonical_content(public.posts)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_publish_canonical_content(public.posts)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The shared status-query budget (D6).
--
-- 30 status queries per minute per token, counted across the worker AND the
-- recovery pass. The counter is durable so two isolates share it; the row lock
-- serialises the two writers.
--
-- The ceiling is 30 and not "whatever the caller asks for": the limit is a
-- provider limit, not a tuning knob, and a caller that passed 300 would have
-- silently bought ten times the budget the design promised.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.reserve_tiktok_status_query(
  p_social_account_id uuid,
  p_limit             integer DEFAULT 30
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now      timestamptz := now();
  v_window   timestamptz;
  v_used     integer;
  v_limit    integer := greatest(1, least(coalesce(p_limit, 30), 30));
BEGIN
  IF p_social_account_id IS NULL THEN
    RETURN false;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.social_accounts a WHERE a.id = p_social_account_id) THEN
    -- A missing account is an observation for the caller, never an exception:
    -- the recovery pass must keep draining the other rows.
    RETURN false;
  END IF;

  INSERT INTO public.tiktok_status_query_budget (social_account_id, window_started_at, used)
  VALUES (p_social_account_id, v_now, 0)
  ON CONFLICT (social_account_id) DO NOTHING;

  SELECT b.window_started_at, b.used INTO v_window, v_used
    FROM public.tiktok_status_query_budget b
   WHERE b.social_account_id = p_social_account_id
     FOR UPDATE;

  IF v_window + interval '1 minute' <= v_now THEN
    v_window := v_now;
    v_used   := 0;
  END IF;

  IF v_used >= v_limit THEN
    RETURN false;
  END IF;

  UPDATE public.tiktok_status_query_budget
     SET window_started_at = v_window,
         used              = v_used + 1
   WHERE social_account_id = p_social_account_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_tiktok_status_query(uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_tiktok_status_query(uuid, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Record the attempt BEFORE the first upload byte (D1).
--
-- THE FENCE IS STRUCTURAL. The parent row is locked first, and under that lock
-- the account, the platform, the content, the target scope and the processing
-- attempt are all validated. A worker whose claim was superseded cannot
-- record, so it cannot upload.
--
-- THE CONTENT IS COMPARED, NOT MERELY HASHED. The caller passes the snapshot
-- it read BEFORE video/init (p_expected_content), or the md5 of the canonical
-- content it computed (p_expected_content_hash), and the function compares it
-- with the content it finds under the parent lock. At least one of the two is
-- required: a caller that passes neither would get a row whose stored hash
-- proves only that the function can hash.
--
-- The canonical content is the shape close_post_fanout builds, so the digest
-- is the one the fan-out closure itself compares. JSON arrays keep their
-- order, so reordering media changes the digest; the metadata is normalised
-- the same way on both sides.
--
-- The row carries NO token, NO upload URL and NO caption: the content is
-- stored as a hash, and platform_posts is readable by its owner under RLS.
--
-- The `deferred` key is stripped: claim_deferred_publishes would otherwise
-- resume this row through process-post as a Meta container.
--
-- PARAMETER COUNT (a deliberate, documented exception to the four-argument
-- rule of the code guard): the leading five are the RPC contract PR B already
-- calls, and the four that follow are the binding it must now send. An RPC's
-- signature is its public interface here, and every sibling in this schema
-- (partner_settle_platform_post takes nine) is positional; folding them into
-- one jsonb would hide the contract from the type generator and from the
-- caller.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_tiktok_publish_attempt(
  p_post_id                        uuid,
  p_social_account_id              uuid,
  p_expected_processing_started_at timestamptz,
  p_publish_id                     text,
  p_response_data                  jsonb DEFAULT '{}'::jsonb,
  p_expected_content               jsonb DEFAULT NULL,
  p_expected_content_hash          text DEFAULT NULL,
  p_expected_target_account_ids    uuid[] DEFAULT NULL,
  p_expected_account_platform_user_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post      public.posts%ROWTYPE;
  v_account   public.social_accounts%ROWTYPE;
  v_existing  public.platform_posts%ROWTYPE;
  v_content   jsonb;
  v_attempt   jsonb;
  v_response  jsonb;
  v_now       timestamptz := now();
  v_id        uuid;
  v_matches   integer;
  v_blocking  integer;
  v_targets   uuid[];
  v_persisted uuid[];
  v_scope     uuid[];
BEGIN
  IF p_post_id IS NULL OR p_social_account_id IS NULL OR p_expected_processing_started_at IS NULL THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: post, account and attempt are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_publish_id IS NULL OR btrim(p_publish_id) = '' OR length(p_publish_id) > 256 THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: publish id must be 1..256 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_response_data IS NOT NULL AND jsonb_typeof(p_response_data) <> 'object' THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: response data must be a JSON object'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_expected_target_account_ids IS NOT NULL
     AND (EXISTS (SELECT 1 FROM unnest(p_expected_target_account_ids) x WHERE x IS NULL)
          OR (SELECT count(DISTINCT x) FROM unnest(p_expected_target_account_ids) x)
             <> cardinality(p_expected_target_account_ids)) THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: expected target scope must not hold NULL or duplicates'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Parent lock first, everywhere in this file.
  SELECT * INTO v_post FROM public.posts p WHERE p.id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: post % does not exist', p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO v_account FROM public.social_accounts a WHERE a.id = p_social_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_tiktok_publish_attempt: account % does not exist', p_social_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- THE INTENDED OWNER AND THE NATIVE PLATFORM. A pairing refusal is an
  -- exception because it is an identity fact, not a state: the caller has the
  -- wrong account for this post and must not learn anything else about it.
  IF v_account.user_id IS DISTINCT FROM v_post.user_id
     OR v_account.platform IS DISTINCT FROM 'tiktok' THEN
    RAISE EXCEPTION
      'record_tiktok_publish_attempt: account % is not a TikTok account of the owner of post % (pairing refused)',
      p_social_account_id, p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- A destination that is no longer connected must not be uploaded to.
  IF NOT coalesce(v_account.is_active, false) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'account_inactive');
  END IF;

  -- THE STABLE BINDING. The worker validated the TikTok identity before
  -- video/init; an account that was re-bound to another identity in between
  -- would upload with the wrong token.
  IF p_expected_account_platform_user_id IS NOT NULL
     AND v_account.platform_user_id IS DISTINCT FROM p_expected_account_platform_user_id THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'account_binding_changed');
  END IF;

  -- The attempt fence. It runs BEFORE the replay, so a superseded worker that
  -- replays its own publish id gets no row back and no authority to upload.
  IF v_post.status IS DISTINCT FROM 'processing'
     OR v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'attempt_changed');
  END IF;

  -- THE INTENDED TARGET. The post has to target TikTok, the account has to be
  -- in the scope the worker was given, and that scope has to be the scope the
  -- attempt enrolled durably.
  IF NOT ('tiktok' = ANY(coalesce(v_post.platforms, ARRAY[]::text[]))) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'target_not_intended');
  END IF;

  IF p_expected_target_account_ids IS NOT NULL
     AND NOT (p_social_account_id = ANY(p_expected_target_account_ids)) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_mismatch');
  END IF;

  IF (v_post.metadata ->> 'attempt_started_at') IS NOT NULL
     AND public.youtube_upload_safe_timestamptz(v_post.metadata ->> 'attempt_started_at')
         IS NOT DISTINCT FROM p_expected_processing_started_at
     AND jsonb_typeof(v_post.metadata -> 'attempt_target_account_ids') = 'array'
     AND jsonb_array_length(v_post.metadata -> 'attempt_target_account_ids') > 0 THEN
    SELECT coalesce(array_agg(x::uuid ORDER BY x), ARRAY[]::uuid[]) INTO v_persisted
      FROM jsonb_array_elements_text(v_post.metadata -> 'attempt_target_account_ids') x;
    IF NOT (p_social_account_id = ANY(v_persisted)) THEN
      RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_mismatch');
    END IF;
    IF p_expected_target_account_ids IS NOT NULL THEN
      SELECT coalesce(array_agg(x ORDER BY x), ARRAY[]::uuid[]) INTO v_scope
        FROM unnest(p_expected_target_account_ids) x;
      IF v_scope IS DISTINCT FROM v_persisted THEN
        RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_mismatch');
      END IF;
    END IF;
    v_targets := v_persisted;
  ELSE
    v_targets := coalesce(
      (SELECT array_agg(x ORDER BY x) FROM unnest(p_expected_target_account_ids) x),
      ARRAY[p_social_account_id]::uuid[]);
  END IF;

  -- THE CONTENT THE WORKER READ BEFORE video/init. Nothing is recorded without
  -- it: a row whose hash was computed from whatever the post happens to hold
  -- now cannot detect the edit it exists to detect.
  v_content := public.tiktok_publish_canonical_content(v_post);

  IF p_expected_content IS NULL AND p_expected_content_hash IS NULL THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'content_unverified');
  END IF;

  IF p_expected_content IS NOT NULL
     AND v_content IS DISTINCT FROM jsonb_set(
           p_expected_content,
           '{metadata}',
           public.normalize_threads_internal_metadata(p_expected_content -> 'metadata'),
           true) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'content_changed');
  END IF;

  IF p_expected_content_hash IS NOT NULL
     AND md5(v_content::text) IS DISTINCT FROM p_expected_content_hash THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'content_changed');
  END IF;

  -- Lost acknowledgement: the same publish id already has its row. ONE row,
  -- or nothing: two rows carrying one publish id are mixed attempts, and a
  -- replay must never be told which of them to use.
  SELECT count(*) INTO v_matches
    FROM public.platform_posts pp
   WHERE pp.post_id = p_post_id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
     AND pp.response_data ->> 'tiktok_publish_id' = p_publish_id;

  IF v_matches > 1 THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'ambiguous_attempt', 'matches', v_matches);
  END IF;

  IF v_matches = 1 THEN
    SELECT * INTO v_existing
      FROM public.platform_posts pp
     WHERE pp.post_id = p_post_id
       AND pp.social_account_id = p_social_account_id
       AND pp.platform = 'tiktok'
       AND pp.response_data ->> 'tiktok_publish_id' = p_publish_id
       FOR UPDATE;

    RETURN jsonb_build_object(
      'recorded', false,
      'reason', 'replay',
      'platform_post_id', v_existing.id,
      'status', v_existing.status
    );
  END IF;

  -- A destination that already holds a publication is never uploaded again.
  SELECT count(*) INTO v_blocking
    FROM public.platform_posts pp
   WHERE pp.post_id = p_post_id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
     AND (
       pp.status IN ('pending', 'success')
       OR coalesce(pp.response_data ->> 'publish_outcome', '') IN ('uncertain', 'cancelled')
     );

  IF v_blocking > 1 THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'ambiguous_attempt', 'matches', v_blocking);
  END IF;

  IF v_blocking = 1 THEN
    SELECT * INTO v_existing
      FROM public.platform_posts pp
     WHERE pp.post_id = p_post_id
       AND pp.social_account_id = p_social_account_id
       AND pp.platform = 'tiktok'
       AND (
         pp.status IN ('pending', 'success')
         OR coalesce(pp.response_data ->> 'publish_outcome', '') IN ('uncertain', 'cancelled')
       )
       FOR UPDATE;

    RETURN jsonb_build_object(
      'recorded', false,
      'reason', CASE
                  WHEN v_existing.status = 'pending' THEN 'attempt_open'
                  WHEN v_existing.status = 'success' THEN 'already_published'
                  ELSE 'outcome_protected'
                END,
      'platform_post_id', v_existing.id,
      'status', v_existing.status
    );
  END IF;

  v_attempt := jsonb_build_object(
    'version', 2,
    'attempt_started_at', p_expected_processing_started_at,
    'recorded_at', v_now,
    'content_hash', md5(v_content::text),
    'target_account_ids', to_jsonb(v_targets),
    'account_platform_user_id', v_account.platform_user_id,
    'next_check_at', v_now + interval '3 minutes',
    'give_up_at', v_now + interval '24 hours',
    'claimed_until', NULL,
    'lease_token', NULL,
    'checks', 0,
    'last_check_at', NULL,
    'last_observation', NULL,
    'polling_stopped_at', NULL,
    'next_event_check_at', v_now + interval '1 minute',
    'event_checks', 0,
    'last_event_check_at', NULL
  );

  v_response := (coalesce(p_response_data, '{}'::jsonb)
                   - 'deferred'
                   - 'tiktok_attempt'
                   - 'tiktok_publish_id')
                || jsonb_build_object(
                     'tiktok_publish_id', p_publish_id,
                     'tiktok_attempt', v_attempt
                   );

  INSERT INTO public.platform_posts (
    post_id, social_account_id, platform, status, platform_post_id, response_data
  )
  VALUES (p_post_id, p_social_account_id, 'tiktok', 'pending', p_publish_id, v_response)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'recorded', true,
    'platform_post_id', v_id,
    'attempt', v_attempt
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. The atomic review submission + attempt (D3).
--
-- WHY IT IS ONE FUNCTION. The review flow recorded the provider publish id
-- with one UPDATE and would have recorded the attempt row with a second call.
-- A worker that died in between left a submission that claims a publish id
-- and no durable row to settle, and a webhook that matched nothing. Both
-- writes happen here, in one transaction, under the parent lock.
--
-- THE SUBMISSION IS CHECKED, NOT TRUSTED:
--   * it belongs to this post, this account and this owner;
--   * it is the CURRENT submission of its draft (no newer revision), so a
--     submission that was reopened and replaced cannot be written to;
--   * its provider publish id is still empty, or already this publish id (a
--     lost acknowledgement replays instead of failing).
--
-- HOW PR B CONSUMES IT. postToTikTok calls this ONCE, after video/init
-- answers and before the first PUT, for a review post:
--
--   SELECT public.record_tiktok_review_publish_attempt(
--     <submission id>, <post id>, <account id>, <processing_started_at>,
--     <publish id>, <response data>, <expected content>, <expected hash>,
--     <expected target account ids>, <expected platform user id>);
--
-- `recorded: false` means NOTHING was written - neither the submission nor a
-- platform row - and the reason tells the worker which of the four refusals
-- it hit. An exception rolls the whole call back, so a submission can never
-- carry a publish id without its attempt row, and an attempt row can never
-- exist without its submission carrying the same publish id.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_tiktok_review_publish_attempt(
  p_submission_id                  uuid,
  p_post_id                        uuid,
  p_social_account_id              uuid,
  p_expected_processing_started_at timestamptz,
  p_publish_id                     text,
  p_response_data                  jsonb DEFAULT '{}'::jsonb,
  p_expected_content               jsonb DEFAULT NULL,
  p_expected_content_hash          text DEFAULT NULL,
  p_expected_target_account_ids    uuid[] DEFAULT NULL,
  p_expected_account_platform_user_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post       public.posts%ROWTYPE;
  v_submission public.tiktok_review_submissions%ROWTYPE;
  v_result     jsonb;
  v_updated    integer;
BEGIN
  IF p_submission_id IS NULL THEN
    RAISE EXCEPTION 'record_tiktok_review_publish_attempt: submission is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Parent lock first, then the submission, everywhere in this file.
  SELECT * INTO v_post FROM public.posts p WHERE p.id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'record_tiktok_review_publish_attempt: post % does not exist', p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO v_submission
    FROM public.tiktok_review_submissions s
   WHERE s.id = p_submission_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'submission_not_found');
  END IF;

  IF v_submission.post_id IS DISTINCT FROM p_post_id
     OR v_submission.social_account_id IS DISTINCT FROM p_social_account_id
     OR v_submission.user_id IS DISTINCT FROM v_post.user_id THEN
    RAISE EXCEPTION
      'record_tiktok_review_publish_attempt: submission % is not the submission of post % on account % (pairing refused)',
      p_submission_id, p_post_id, p_social_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- STALE REOPEN. A reopened draft has a newer submission; the old one is
  -- history and must never receive a publish id again.
  IF EXISTS (
    SELECT 1 FROM public.tiktok_review_submissions newer
     WHERE newer.draft_id = v_submission.draft_id
       AND newer.user_id = v_submission.user_id
       AND (newer.revision > v_submission.revision
            OR (newer.revision = v_submission.revision AND newer.created_at > v_submission.created_at))
  ) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'submission_superseded');
  END IF;

  IF v_submission.dispatch_state NOT IN ('publishing', 'unknown') THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'submission_not_dispatching',
                              'dispatch_state', v_submission.dispatch_state);
  END IF;

  IF v_submission.provider_publish_id IS NOT NULL
     AND v_submission.provider_publish_id IS DISTINCT FROM p_publish_id THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'submission_publish_id_conflict');
  END IF;

  v_result := public.record_tiktok_publish_attempt(
    p_post_id,
    p_social_account_id,
    p_expected_processing_started_at,
    p_publish_id,
    p_response_data,
    p_expected_content,
    p_expected_content_hash,
    p_expected_target_account_ids,
    p_expected_account_platform_user_id
  );

  IF coalesce((v_result ->> 'recorded')::boolean, false) IS NOT TRUE
     AND (v_result ->> 'reason') IS DISTINCT FROM 'replay' THEN
    -- Nothing was written by the attempt call, and nothing is written here:
    -- a refusal must leave the submission exactly as it was.
    RETURN v_result || jsonb_build_object('submission_id', p_submission_id);
  END IF;

  -- A lost acknowledgement replays onto the row that already exists; the
  -- submission still has to carry the publish id that row was recorded with.

  UPDATE public.tiktok_review_submissions
     SET provider_publish_id = p_publish_id,
         last_status_check_at = now()
   WHERE id = p_submission_id
     AND (provider_publish_id IS NULL OR provider_publish_id = p_publish_id);

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    -- The attempt row was inserted in this transaction; an exception here
    -- rolls it back, so the two writes can never disagree.
    RAISE EXCEPTION 'record_tiktok_review_publish_attempt: submission % could not be stamped', p_submission_id
      USING ERRCODE = 'serialization_failure';
  END IF;

  RETURN v_result || jsonb_build_object('submission_id', p_submission_id, 'submission_recorded', true);
END;
$$;

REVOKE ALL ON FUNCTION public.record_tiktok_review_publish_attempt(uuid, uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_tiktok_review_publish_attempt(uuid, uuid, uuid, timestamptz, text, jsonb, jsonb, text, uuid[], text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5. The claims (D2c, D6, D8).
--
-- TWO CLAIMS, ONE LEASE. The polling claim hands out the rows a status query
-- may be spent on; the event claim hands out the rows whose only remaining
-- work is replaying saved events, or stopping the polling and alerting. They
-- share the lease fields, so one row is never held by both.
--
-- WHY THE SECOND CLAIM EXISTS. The polling claim deliberately excludes a row
-- whose horizon has passed, a row whose token answered invalid and a row whose
-- account was re-bound. With only that claim, a late saved event could never
-- be replayed for exactly those rows - the pass would never see them - which
-- contradicts D2c ("bounded saved-event replay runs independently of the
-- provider polling cutoff"). The event claim makes that work reachable WITHOUT
-- a provider call.
--
-- THE BINDING FENCES THE STATUS QUERY. A row whose account was re-bound to
-- another TikTok identity is not polled: the token would answer for a
-- different account than the one the publish id belongs to. It stays reachable
-- through the event claim, so it can still be settled from saved evidence and
-- still reach the horizon.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_tiktok_publish_checks(
  p_limit integer DEFAULT 5,
  p_lease interval DEFAULT interval '2 minutes'
)
RETURNS TABLE (
  platform_post_id   uuid,
  post_id            uuid,
  social_account_id  uuid,
  publish_id         text,
  lease_token        uuid,
  checks             integer,
  give_up_at         timestamptz,
  attempt_started_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit integer := least(10, greatest(0, coalesce(p_limit, 5)));
  v_lease interval := greatest(interval '30 seconds',
                               least(coalesce(p_lease, interval '2 minutes'), interval '10 minutes'));
BEGIN
  IF v_limit = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH due AS (
    SELECT pp.id
      FROM public.platform_posts pp
      JOIN public.posts p ON p.id = pp.post_id
      JOIN public.social_accounts a ON a.id = pp.social_account_id
     WHERE pp.platform = 'tiktok'
       AND pp.status = 'pending'
       AND pp.response_data ? 'tiktok_attempt'
       AND NOT (pp.response_data ? 'deferred')
       -- The two carriers of the publish id have to agree, or the row was
       -- written by something that is not this contract.
       AND pp.platform_post_id IS NOT DISTINCT FROM pp.response_data ->> 'tiktok_publish_id'
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_check_at}'),
                    '-infinity'::timestamptz) <= now()
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                    '-infinity'::timestamptz) <= now()
       AND pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NULL
       AND a.user_id = p.user_id
       AND a.platform = 'tiktok'
       AND coalesce(a.is_active, false)
       -- The stable binding of the attempt: an account that was re-bound to
       -- another TikTok identity must not be polled with the new token.
       AND (
         pp.response_data #>> '{tiktok_attempt,account_platform_user_id}' IS NULL
         OR a.platform_user_id IS NOT DISTINCT FROM pp.response_data #>> '{tiktok_attempt,account_platform_user_id}'
       )
       AND (
         coalesce(pp.response_data #>> '{tiktok_attempt,last_observation}', '')
           IS DISTINCT FROM 'unavailable:TOKEN_INVALID'
         OR a.updated_at > coalesce(
              public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,last_check_at}'),
              '-infinity'::timestamptz)
       )
     ORDER BY pp.created_at
     LIMIT v_limit
       FOR UPDATE OF pp SKIP LOCKED
  )
  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'claimed_until', now() + v_lease,
             'lease_token', gen_random_uuid()
           ),
           true)
    FROM due
   WHERE pp.id = due.id
   RETURNING
     pp.id,
     pp.post_id,
     pp.social_account_id,
     pp.response_data ->> 'tiktok_publish_id',
     (pp.response_data #>> '{tiktok_attempt,lease_token}')::uuid,
     coalesce(
       CASE WHEN pp.response_data #>> '{tiktok_attempt,checks}' ~ '^[0-9]{1,9}$'
            THEN (pp.response_data #>> '{tiktok_attempt,checks}')::integer END,
       0),
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,give_up_at}'),
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_checks(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_checks(integer, interval)
  TO service_role;

CREATE OR REPLACE FUNCTION public.claim_tiktok_publish_event_work(
  p_limit integer DEFAULT 5,
  p_lease interval DEFAULT interval '2 minutes'
)
RETURNS TABLE (
  platform_post_id   uuid,
  post_id            uuid,
  social_account_id  uuid,
  publish_id         text,
  lease_token        uuid,
  checks             integer,
  give_up_at         timestamptz,
  attempt_started_at timestamptz,
  has_events         boolean,
  polling_stopped_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit integer := least(10, greatest(0, coalesce(p_limit, 5)));
  v_lease interval := greatest(interval '30 seconds',
                               least(coalesce(p_lease, interval '2 minutes'), interval '10 minutes'));
BEGIN
  IF v_limit = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH due AS (
    SELECT pp.id,
           EXISTS (
             SELECT 1 FROM public.tiktok_webhook_events e
              WHERE e.publish_id = pp.response_data ->> 'tiktok_publish_id'
                AND e.applied_at IS NULL
           ) AS has_events
      FROM public.platform_posts pp
      JOIN public.posts p ON p.id = pp.post_id
      JOIN public.social_accounts a ON a.id = pp.social_account_id
     WHERE pp.platform = 'tiktok'
       AND pp.status = 'pending'
       AND pp.response_data ? 'tiktok_attempt'
       AND NOT (pp.response_data ? 'deferred')
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                    '-infinity'::timestamptz) <= now()
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_event_check_at}'),
                    '-infinity'::timestamptz) <= now()
       AND a.user_id = p.user_id
       AND a.platform = 'tiktok'
       AND (
         -- Exactly the rows the polling claim cannot take.
         pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NOT NULL
         OR NOT coalesce(a.is_active, false)
         OR (
           pp.response_data #>> '{tiktok_attempt,account_platform_user_id}' IS NOT NULL
           AND a.platform_user_id IS DISTINCT FROM pp.response_data #>> '{tiktok_attempt,account_platform_user_id}'
         )
         OR (
           coalesce(pp.response_data #>> '{tiktok_attempt,last_observation}', '') = 'unavailable:TOKEN_INVALID'
           AND a.updated_at <= coalesce(
                 public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,last_check_at}'),
                 '-infinity'::timestamptz)
         )
       )
       AND (
         EXISTS (
           SELECT 1 FROM public.tiktok_webhook_events e
            WHERE e.publish_id = pp.response_data ->> 'tiktok_publish_id'
              AND e.applied_at IS NULL
         )
         -- The horizon must be able to stop the polling and alert even when
         -- no event ever arrives and even when the token is invalid.
         OR (
           pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NULL
           AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,give_up_at}'),
                        'infinity'::timestamptz) <= now()
         )
       )
     ORDER BY (
       EXISTS (
         SELECT 1 FROM public.tiktok_webhook_events e
          WHERE e.publish_id = pp.response_data ->> 'tiktok_publish_id'
            AND e.applied_at IS NULL
       )
     ) DESC, pp.created_at
     LIMIT v_limit
       FOR UPDATE OF pp SKIP LOCKED
  )
  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'claimed_until', now() + v_lease,
             'lease_token', gen_random_uuid()
           ),
           true)
    FROM due
   WHERE pp.id = due.id
   RETURNING
     pp.id,
     pp.post_id,
     pp.social_account_id,
     pp.response_data ->> 'tiktok_publish_id',
     (pp.response_data #>> '{tiktok_attempt,lease_token}')::uuid,
     coalesce(
       CASE WHEN pp.response_data #>> '{tiktok_attempt,checks}' ~ '^[0-9]{1,9}$'
            THEN (pp.response_data #>> '{tiktok_attempt,checks}')::integer END,
       0),
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,give_up_at}'),
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}'),
     due.has_events,
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,polling_stopped_at}');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_event_work(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_event_work(integer, interval)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Hand a claimed attempt back (D6, D8).
--
-- Every hand-back is a compare-and-set on THREE things: the row is still
-- pending, the lease token is still this caller's, and the lease is still
-- LIVE. The third one is what a token alone does not prove: a lease that
-- expired and was not yet replaced belongs to nobody, and a pass that writes
-- under it would overwrite the schedule of the pass that is about to claim
-- the row.
--
-- The account checks are the claim's: a row whose account changed owner is
-- not handed back by a pass that should never have claimed it.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.reschedule_tiktok_publish_check(
  p_platform_post_id uuid,
  p_lease_token      uuid,
  p_next_check_at    timestamptz,
  p_observation      text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_next timestamptz;
BEGIN
  IF p_platform_post_id IS NULL OR p_lease_token IS NULL THEN
    RETURN false;
  END IF;

  v_next := greatest(now() + interval '30 seconds',
                     least(coalesce(p_next_check_at, now() + interval '1 hour'),
                           now() + interval '1 hour'));

  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'next_check_at', v_next,
             'claimed_until', NULL,
             'lease_token', NULL,
             'checks', coalesce(
               CASE WHEN pp.response_data #>> '{tiktok_attempt,checks}' ~ '^[0-9]{1,9}$'
                    THEN (pp.response_data #>> '{tiktok_attempt,checks}')::integer END,
               0) + 1,
             'last_check_at', now(),
             'last_observation', left(coalesce(p_observation, ''), 200)
           ),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND pp.response_data ? 'tiktok_attempt'
     AND pp.response_data #>> '{tiktok_attempt,lease_token}' = p_lease_token::text
     AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                  '-infinity'::timestamptz) > now()
     AND p.id = pp.post_id
     AND a.id = pp.social_account_id
     AND a.user_id = p.user_id
     AND a.platform = 'tiktok';

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)
  TO service_role;

-- The same hand-back for the event path: it schedules the NEXT event look and
-- never touches the polling schedule or the stop marker.
CREATE OR REPLACE FUNCTION public.reschedule_tiktok_publish_event_check(
  p_platform_post_id    uuid,
  p_lease_token         uuid,
  p_next_event_check_at timestamptz,
  p_observation         text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_next timestamptz;
BEGIN
  IF p_platform_post_id IS NULL OR p_lease_token IS NULL THEN
    RETURN false;
  END IF;

  v_next := greatest(now() + interval '30 seconds',
                     least(coalesce(p_next_event_check_at, now() + interval '1 hour'),
                           now() + interval '1 hour'));

  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'next_event_check_at', v_next,
             'claimed_until', NULL,
             'lease_token', NULL,
             'event_checks', coalesce(
               CASE WHEN pp.response_data #>> '{tiktok_attempt,event_checks}' ~ '^[0-9]{1,9}$'
                    THEN (pp.response_data #>> '{tiktok_attempt,event_checks}')::integer END,
               0) + 1,
             'last_event_check_at', now(),
             'last_event_observation', left(coalesce(p_observation, ''), 200)
           ),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND pp.response_data ? 'tiktok_attempt'
     AND pp.response_data #>> '{tiktok_attempt,lease_token}' = p_lease_token::text
     AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                  '-infinity'::timestamptz) > now()
     AND p.id = pp.post_id
     AND a.id = pp.social_account_id
     AND a.user_id = p.user_id
     AND a.platform = 'tiktok';

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.reschedule_tiktok_publish_event_check(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_tiktok_publish_event_check(uuid, uuid, timestamptz, text)
  TO service_role;

-- The horizon (D2c): stop polling, keep the row pending, never invent a
-- failure. Retry stays blocked because post_retry_block_reason answers
-- `publish_in_flight` for a pending row.
CREATE OR REPLACE FUNCTION public.stop_tiktok_publish_polling(
  p_platform_post_id uuid,
  p_lease_token      uuid,
  p_observation      text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_platform_post_id IS NULL OR p_lease_token IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'polling_stopped_at', now(),
             'claimed_until', NULL,
             'lease_token', NULL,
             'checks', coalesce(
               CASE WHEN pp.response_data #>> '{tiktok_attempt,checks}' ~ '^[0-9]{1,9}$'
                    THEN (pp.response_data #>> '{tiktok_attempt,checks}')::integer END,
               0) + 1,
             'last_check_at', now(),
             'last_observation', left(coalesce(p_observation, ''), 200)
           ),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND pp.response_data ? 'tiktok_attempt'
     AND pp.response_data #>> '{tiktok_attempt,lease_token}' = p_lease_token::text
     AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                  '-infinity'::timestamptz) > now()
     AND pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NULL
     AND p.id = pp.post_id
     AND a.id = pp.social_account_id
     AND a.user_id = p.user_id
     AND a.platform = 'tiktok';

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.stop_tiktok_publish_polling(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stop_tiktok_publish_polling(uuid, uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. The fan-out a worker never closed (D7).
--
-- WHY IT EXISTS. The notification enrolment writes the attempt's destinations
-- durably BEFORE any provider call, and the worker closes the fan-out at the
-- END with the exact rows it wrote. A worker that died in between - after the
-- registration and before the bytes, after the last byte, or between the
-- settlement and the closure - leaves the candidate open, and
-- partner_settle_platform_post can only close a fan-out that is ALREADY
-- closed. The generic sweeper skips a post that has a pending row, so the post
-- waits in `processing` for a closure that never comes.
--
-- THE SCOPE IS NOT GUESSED. The destinations come from the enrolled candidate
-- (`target_account_ids`), the retained successes from the same candidate, and
-- the rows from the database: the rows of this post, for those accounts, that
-- belong to this attempt. That is the authority close_post_fanout itself
-- applies to the ids it is given.
--
-- A MISSING ROW IS AMBIGUOUS, NEVER "NEVER STARTED". Only the TikTok attempt
-- row is written BEFORE the provider call; every other platform writes its row
-- AFTER the provider call, so a missing sibling row proves nothing. Such a
-- destination is closed with the stable, NON-RETRYABLE ambiguous marker
-- (partner_close_ambiguous_destination): nothing is republished, nothing is
-- assumed, and a human checks it. A destination that still holds a PENDING
-- row of another attempt is refused instead: closing would freeze a scope
-- somebody else still owns.
--
-- THE QUIESCENCE BOUNDARY. The closure may only be made once the worker of
-- the attempt cannot write any more, because a live worker is about to write
-- the very row the scope is missing. The recovery waits until
-- processing_started_at + tiktok_publish_attempt_quiet_after() has passed and
-- says so until then; the pass calls it again, so the wait is bounded.
--
-- ONE FINAL NOTIFICATION. The closure readies the enrolled candidate exactly
-- once, and the existing notification claim refuses a consumed candidate, so
-- the recovery can never produce a second notice.
--
-- NOTHING IS REVIVED. A cancelled, replaced or edited parent fails the
-- attempt and content fences and is left exactly as it is.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.recover_tiktok_publish_fanout(
  p_post_id uuid,
  p_platform_post_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post      public.posts%ROWTYPE;
  v_candidate jsonb;
  v_attempt   timestamptz;
  v_content   jsonb;
  v_targets   uuid[];
  v_retained  uuid[];
  v_rows      uuid[];
  v_unknown   uuid[] := ARRAY[]::uuid[];
  v_removed   uuid[] := ARRAY[]::uuid[];
  v_blocked   uuid[] := ARRAY[]::uuid[];
  v_platform  text;
  v_new_row   uuid;
  v_closed    jsonb;
  r_target    record;
BEGIN
  IF p_post_id IS NULL THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'invalid_arguments');
  END IF;

  -- Parent lock first.
  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'post_not_found');
  END IF;

  -- A parent that already reached a terminal status keeps it, whatever its
  -- metadata holds: an owner cancellation strips the candidate, and a failed
  -- parent of the same attempt is NEVER rolled back to completed.
  IF v_post.status IS DISTINCT FROM 'processing' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'parent_not_processing',
                              'current_status', v_post.status);
  END IF;

  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NULL THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'no_candidate');
  END IF;

  v_attempt := public.youtube_upload_safe_timestamptz(v_candidate ->> 'attempt_started_at');
  IF v_attempt IS NULL OR v_post.processing_started_at IS DISTINCT FROM v_attempt THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'stale_attempt');
  END IF;

  v_content := public.tiktok_publish_canonical_content(v_post);

  IF (v_candidate ->> 'content_hash') IS DISTINCT FROM md5(v_content::text) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'content_changed');
  END IF;

  IF (v_candidate ->> 'fanout_closed') = 'true' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'already_closed');
  END IF;

  IF coalesce((v_candidate ->> 'consumed')::boolean, false) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'candidate_already_consumed');
  END IF;

  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_targets
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;
  -- close_post_fanout compares the retained ids as text-sorted arrays, so the
  -- order read here has to be that order and not the stored one.
  SELECT coalesce(array_agg(x::uuid ORDER BY x::text), ARRAY[]::uuid[]) INTO v_retained
    FROM jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids') x;
  IF cardinality(v_targets) = 0 THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'no_target_scope');
  END IF;

  -- THE QUIESCENCE BOUNDARY.
  IF v_post.processing_started_at IS NOT NULL
     AND now() < v_post.processing_started_at + public.tiktok_publish_attempt_quiet_after() THEN
    IF (v_candidate ->> 'fanout_state') IS DISTINCT FROM 'tiktok_attempt_running' THEN
      v_candidate := v_candidate || jsonb_build_object(
        'fanout_state', 'tiktok_attempt_running',
        'fanout_recovered_at', now(),
        'fanout_recovery_reason', 'the worker of this attempt may still be publishing, so the fanout scope is not closed yet'
      );
      UPDATE public.posts
         SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
       WHERE id = v_post.id;
    END IF;
    RETURN jsonb_build_object(
      'recovered', false,
      'reason', 'attempt_may_still_be_running',
      'quiet_after', v_post.processing_started_at + public.tiktok_publish_attempt_quiet_after()
    );
  END IF;

  -- The rows this attempt owns, for its own destinations.
  SELECT coalesce(array_agg(pp.id ORDER BY pp.id), ARRAY[]::uuid[]) INTO v_rows
    FROM public.platform_posts pp
   WHERE pp.post_id = v_post.id
     AND pp.social_account_id = ANY(v_targets)
     AND (
       pp.created_at >= v_attempt
       OR public.youtube_upload_safe_timestamptz(pp.response_data #>> '{deferred,attempt_started_at}') = v_attempt
       OR public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}') = v_attempt
     );

  FOR r_target IN SELECT unnest(v_targets) AS account_id LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.platform_posts pp
       WHERE pp.id = ANY(v_rows) AND pp.social_account_id = r_target.account_id
    ) THEN
      -- A destination whose only rows belong to ANOTHER attempt and are still
      -- pending is not this attempt's business: closing would freeze a scope
      -- somebody else still owns.
      IF EXISTS (
        SELECT 1 FROM public.platform_posts pp
         WHERE pp.post_id = v_post.id
           AND pp.social_account_id = r_target.account_id
           AND pp.status = 'pending'
           AND NOT (pp.id = ANY(v_rows))
      ) THEN
        v_blocked := array_append(v_blocked, r_target.account_id);
        CONTINUE;
      END IF;

      SELECT sa.platform INTO v_platform
        FROM public.social_accounts sa
       WHERE sa.id = r_target.account_id
         AND sa.user_id = v_post.user_id;

      IF v_platform IS NULL THEN
        -- The account is gone or belongs to somebody else. It cannot be
        -- published to, so it leaves the scope IN THIS TRANSACTION; the
        -- unknown outcome stays recorded in the candidate.
        v_removed := array_append(v_removed, r_target.account_id);
        v_unknown := array_append(v_unknown, r_target.account_id);
        CONTINUE;
      END IF;

      v_new_row := public.partner_close_ambiguous_destination(v_post.id, r_target.account_id, v_platform);
      IF v_new_row IS NOT NULL THEN
        v_rows := array_append(v_rows, v_new_row);
      END IF;
      v_unknown := array_append(v_unknown, r_target.account_id);
    END IF;
  END LOOP;

  IF cardinality(v_blocked) > 0 THEN
    IF (v_candidate ->> 'fanout_state') IS DISTINCT FROM 'tiktok_foreign_attempt_pending' THEN
      v_candidate := v_candidate || jsonb_build_object(
        'fanout_state', 'tiktok_foreign_attempt_pending',
        'fanout_blocked_account_ids', to_jsonb(v_blocked),
        'fanout_recovered_at', now(),
        'fanout_recovery_reason', 'these destinations still hold a pending row of another attempt, so their scope is not closed here'
      );
      UPDATE public.posts
         SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
       WHERE id = v_post.id;
    END IF;
    RETURN jsonb_build_object(
      'recovered', false,
      'reason', 'foreign_attempt_pending',
      'blocked_account_ids', to_jsonb(v_blocked)
    );
  END IF;

  IF cardinality(v_removed) > 0 THEN
    v_candidate := v_candidate || jsonb_build_object(
      'target_account_ids', (
        SELECT coalesce(jsonb_agg(x), '[]'::jsonb)
          FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x
         WHERE NOT (x::uuid = ANY(v_removed))
      )
    );
  END IF;

  IF cardinality(v_unknown) > 0 THEN
    v_candidate := v_candidate || jsonb_build_object(
      'fanout_state', 'tiktok_unknown_scope',
      'fanout_unknown_account_ids', to_jsonb(v_unknown),
      'fanout_recovered_at', now(),
      'fanout_recovery_reason', 'these destinations have no result row, so their outcome is unknown and they are not retried automatically'
    );
    UPDATE public.posts
       SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
     WHERE id = v_post.id;
    SELECT * INTO v_post FROM public.posts WHERE id = p_post_id;
    v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  END IF;

  v_closed := public.close_post_fanout(
    v_post.id,
    v_attempt,
    v_candidate -> 'content_fence',
    v_rows,
    v_retained
  );

  RETURN jsonb_build_object(
    'recovered', coalesce((v_closed ->> 'closed')::boolean, false),
    'reason', v_closed ->> 'error',
    'closed', v_closed,
    'unknown_account_ids', to_jsonb(v_unknown),
    'platform_post_id', p_platform_post_id
  );
END;
$$;

COMMENT ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid) IS
  'Closes the post fanout for a TikTok attempt whose worker died between the '
  'registration and the closure. A destination without a result row has an '
  'UNKNOWN outcome -- the other platforms record their result after the '
  'provider call -- so it is terminalised with a non-retryable reason that '
  'asks for a manual check, and nothing is replayed. The closure waits until '
  'the worker of the attempt cannot write any more.';

REVOKE ALL ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 8. Settle exactly one attempt from authoritative evidence (D3, D5, D7).
--
-- One transaction, parent lock first. The target is exact: one row, one
-- account, one publish id, and exactly ONE row of this destination may carry
-- that publish id.
--
-- A parent that is no longer `processing` is never rolled up: late evidence
-- settles the ROW and leaves a completed, failed or cancelled parent exactly
-- as it is. That is what stops a same-timestamp `failed` parent from being
-- rolled back to `completed`.
--
-- When the parent attempt is current and the fan-out was never closed, the
-- row is settled here and the fan-out is recovered in the same transaction
-- (section 7): the settlement must not wait for a closure that died with the
-- worker.
--
-- A legacy row (no tiktok_attempt) keeps today's behaviour exactly.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.settle_tiktok_publish_attempt(
  p_platform_post_id  uuid,
  p_publish_id        text,
  p_social_account_id uuid,
  p_status            text,
  p_provider_post_id  text DEFAULT NULL,
  p_provider_post_url text DEFAULT NULL,
  p_error_message     text DEFAULT NULL,
  p_response_data     jsonb DEFAULT NULL,
  p_lease_token       uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row            public.platform_posts%ROWTYPE;
  v_post           public.posts%ROWTYPE;
  v_attempt        jsonb;
  v_attempt_start  timestamptz;
  v_content        jsonb;
  v_parent_current boolean := false;
  v_response       jsonb;
  v_workspace      uuid;
  v_event          text;
  v_enqueued       integer := 0;
  v_result         jsonb;
  v_recovery       jsonb;
  v_matches        integer;
  v_candidate      jsonb;
BEGIN
  IF p_platform_post_id IS NULL OR p_publish_id IS NULL OR p_social_account_id IS NULL THEN
    RAISE EXCEPTION 'settle_tiktok_publish_attempt: row, publish id and account are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- A NULL status is not a terminal status. `NULL NOT IN (...)` is NULL, so
  -- the obvious test lets it through and the row would be written with a NULL
  -- status.
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'settle_tiktok_publish_attempt: % is not a terminal status', coalesce(p_status, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Parent lock first.
  SELECT p.* INTO v_post
    FROM public.posts p
    JOIN public.platform_posts pp ON pp.post_id = p.id
   WHERE pp.id = p_platform_post_id
     FOR UPDATE OF p;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'settle_tiktok_publish_attempt: no platform_post %', p_platform_post_id
      USING ERRCODE = 'no_data_found';
  END IF;

  SELECT * INTO v_row
    FROM public.platform_posts pp
   WHERE pp.id = p_platform_post_id
     FOR UPDATE;

  IF v_row.platform IS DISTINCT FROM 'tiktok'
     OR v_row.social_account_id IS DISTINCT FROM p_social_account_id
     OR v_row.post_id IS DISTINCT FROM v_post.id
     OR v_row.response_data ->> 'tiktok_publish_id' IS DISTINCT FROM p_publish_id THEN
    RAISE EXCEPTION
      'settle_tiktok_publish_attempt: row % is not the TikTok attempt for publish id % on account % (target refused)',
      p_platform_post_id, p_publish_id, p_social_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- ONE UNIQUELY MATCHED ATTEMPT. Two rows of this destination carrying one
  -- publish id are mixed attempts; nothing is guessed and nothing is settled.
  SELECT count(*) INTO v_matches
    FROM public.platform_posts pp
   WHERE pp.post_id = v_post.id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
     AND pp.response_data ->> 'tiktok_publish_id' = p_publish_id;

  IF v_matches <> 1 THEN
    RAISE EXCEPTION
      'settle_tiktok_publish_attempt: publish id % matches % rows of post % on account % (ambiguous target refused)',
      p_publish_id, v_matches, v_post.id, p_social_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.social_accounts a
     WHERE a.id = p_social_account_id
       AND a.user_id = v_post.user_id
       AND a.platform = 'tiktok'
  ) THEN
    RAISE EXCEPTION
      'settle_tiktok_publish_attempt: account % does not belong to the owner of post % (cross-tenant pairing refused)',
      p_social_account_id, v_post.id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  v_attempt := v_row.response_data -> 'tiktok_attempt';

  -- A recovery pass that lost its lease writes nothing. The webhook and the
  -- review reader pass no token and are not fenced by one.
  IF p_lease_token IS NOT NULL
     AND v_attempt IS NOT NULL
     AND jsonb_typeof(v_attempt) = 'object'
     AND (
       v_attempt ->> 'lease_token' IS DISTINCT FROM p_lease_token::text
       OR coalesce(public.youtube_upload_safe_timestamptz(v_attempt ->> 'claimed_until'),
                   '-infinity'::timestamptz) <= now()
     ) THEN
    RETURN jsonb_build_object(
      'settled', false,
      'reason', 'stale_lease',
      'platform_post_id', v_row.id,
      'status', v_row.status
    );
  END IF;

  -- Already terminal: read the stored winner. A later public id enriches a
  -- stored success and nothing else; a contradicting outcome changes nothing.
  IF v_row.status IN ('success', 'failed') THEN
    IF v_row.status = 'success'
       AND p_status = 'success'
       AND p_provider_post_id IS NOT NULL
       AND (v_row.platform_post_url IS NULL OR v_row.platform_post_id = p_publish_id) THEN
      UPDATE public.platform_posts
         SET platform_post_id  = p_provider_post_id,
             platform_post_url = coalesce(p_provider_post_url, platform_post_url)
       WHERE id = p_platform_post_id
         AND status = 'success'
         AND (platform_post_url IS NULL OR platform_post_id = p_publish_id)
      RETURNING * INTO v_row;
    END IF;

    RETURN jsonb_build_object(
      'settled', false,
      'reason', 'already_terminal',
      'platform_post_id', v_row.id,
      'status', v_row.status,
      'provider_post_id', v_row.platform_post_id,
      'provider_post_url', v_row.platform_post_url,
      'error_message', v_row.error_message
    );
  END IF;

  -- The stored document is the base: a caller-supplied document adds to it and
  -- never drops the keys the row already carries (the legacy pending insert
  -- writes account_username, and the webhook matches on tiktok_publish_id).
  v_response := coalesce(v_row.response_data, '{}'::jsonb)
                || (coalesce(p_response_data, '{}'::jsonb) - 'deferred' - 'tiktok_attempt')
                || jsonb_build_object('tiktok_publish_id', p_publish_id);

  -- Legacy row: today's settlement, unchanged.
  IF v_attempt IS NULL OR jsonb_typeof(v_attempt) <> 'object' THEN
    RETURN public.partner_settle_platform_post(
      p_platform_post_id,
      v_row.post_id,
      p_social_account_id,
      'tiktok',
      p_status,
      p_provider_post_id,
      p_provider_post_url,
      p_error_message,
      v_response
    );
  END IF;

  v_attempt_start := public.youtube_upload_safe_timestamptz(v_attempt ->> 'attempt_started_at');

  v_content := public.tiktok_publish_canonical_content(v_post);

  -- THE PARENT MUST STILL BE PROCESSING. A parent that already reached
  -- `completed`, `failed` or was cancelled keeps its own outcome: a failed
  -- parent of the same attempt is never rolled back to completed by late
  -- evidence.
  v_parent_current := v_attempt_start IS NOT NULL
    AND v_post.processing_started_at IS NOT DISTINCT FROM v_attempt_start
    AND md5(v_content::text) IS NOT DISTINCT FROM (v_attempt ->> 'content_hash')
    AND v_post.status = 'processing';

  v_response := v_response || jsonb_build_object(
    'tiktok_attempt', v_attempt || jsonb_build_object(
      'claimed_until', NULL,
      'lease_token', NULL,
      'settled_at', now(),
      'settled_status', p_status,
      'settled_parent_current', v_parent_current
    ));

  v_candidate := v_post.metadata -> 'legacy_notification_candidate';

  IF v_parent_current AND (v_candidate IS NULL OR (v_candidate ->> 'fanout_closed') = 'true') THEN
    v_result := public.partner_settle_platform_post(
      p_platform_post_id,
      v_row.post_id,
      p_social_account_id,
      'tiktok',
      p_status,
      p_provider_post_id,
      p_provider_post_url,
      p_error_message,
      v_response
    );
    RETURN v_result || jsonb_build_object('parent_rolled_up', true);
  END IF;

  -- The row records the truth on its own: either the parent is no longer this
  -- attempt's, or the worker never closed the fan-out (D7) and the closure is
  -- recovered below.
  UPDATE public.platform_posts
     SET status            = p_status,
         platform_post_id  = coalesce(p_provider_post_id, platform_post_id),
         platform_post_url = coalesce(p_provider_post_url, platform_post_url),
         error_message     = coalesce(p_error_message, error_message),
         response_data     = v_response,
         posted_at         = CASE WHEN p_status = 'success'
                                  THEN coalesce(posted_at, now()) ELSE posted_at END
   WHERE id = p_platform_post_id
     AND status = 'pending'
   RETURNING * INTO v_row;

  IF NOT FOUND THEN
    SELECT * INTO v_row FROM public.platform_posts WHERE id = p_platform_post_id;
    RETURN jsonb_build_object(
      'settled', false,
      'reason', 'already_terminal',
      'platform_post_id', v_row.id,
      'status', v_row.status,
      'provider_post_id', v_row.platform_post_id,
      'provider_post_url', v_row.platform_post_url,
      'error_message', v_row.error_message
    );
  END IF;

  v_workspace := public.partner_workspace_of_account(v_row.social_account_id);
  IF v_workspace IS NOT NULL THEN
    v_event := CASE WHEN p_status = 'success' THEN 'post.published' ELSE 'post.failed' END;
    v_enqueued := public.partner_emit_webhook_event(
      v_workspace,
      v_event,
      v_event || ':' || v_row.id::text,
      jsonb_build_object(
        'post_id', v_row.post_id,
        'platform_post_id', v_row.id,
        'platform', v_row.platform,
        'account_id', v_row.social_account_id,
        'status', v_row.status,
        'provider_post_id', v_row.platform_post_id,
        'provider_post_url', v_row.platform_post_url,
        'error_message', v_row.error_message,
        'posted_at', v_row.posted_at,
        'post_status', v_post.status
      ),
      v_row.platform,
      v_row.social_account_id,
      coalesce(v_row.posted_at, now())
    );
  END IF;

  v_recovery := NULL;
  IF v_parent_current THEN
    v_recovery := public.recover_tiktok_publish_fanout(v_post.id, p_platform_post_id);
  END IF;

  RETURN jsonb_build_object(
    'settled', true,
    'platform_post_id', v_row.id,
    'status', v_row.status,
    'parent_rolled_up', coalesce((v_recovery ->> 'recovered')::boolean, false),
    'post_status', (SELECT status FROM public.posts WHERE id = v_post.id),
    'enqueued', v_enqueued,
    'fanout_recovery', v_recovery
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 9. The review orphan (D3): settle under the parent lock, and refuse when a
-- TikTok row for that post and account already exists. An orphan can never
-- create a second row, and a race between the orphan settle and an attempt
-- registration serialises on the parent lock.
--
-- THE SUBMISSION IS PART OF THE TARGET. The orphan settle answers for ONE
-- submission and ONE publish id: the submission has to exist, belong to this
-- post, account and owner, still be the current submission of its draft, and
-- carry exactly this publish id. A submission that was reopened and replaced
-- is history; its publish id settles nothing.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.settle_tiktok_orphan_publish(
  p_submission_id     uuid,
  p_post_id           uuid,
  p_social_account_id uuid,
  p_publish_id        text,
  p_status            text,
  p_provider_post_id  text DEFAULT NULL,
  p_provider_post_url text DEFAULT NULL,
  p_error_message     text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post       public.posts%ROWTYPE;
  v_submission public.tiktok_review_submissions%ROWTYPE;
  v_existing   public.platform_posts%ROWTYPE;
BEGIN
  IF p_submission_id IS NULL OR p_post_id IS NULL OR p_social_account_id IS NULL OR p_publish_id IS NULL THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: submission, post, account and publish id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: % is not a terminal status', coalesce(p_status, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Parent lock first.
  SELECT * INTO v_post FROM public.posts p WHERE p.id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: post % does not exist', p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO v_submission
    FROM public.tiktok_review_submissions s
   WHERE s.id = p_submission_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('settled', false, 'reason', 'submission_not_found');
  END IF;

  IF v_submission.post_id IS DISTINCT FROM p_post_id
     OR v_submission.social_account_id IS DISTINCT FROM p_social_account_id
     OR v_submission.user_id IS DISTINCT FROM v_post.user_id THEN
    RAISE EXCEPTION
      'settle_tiktok_orphan_publish: submission % is not the submission of post % on account % (pairing refused)',
      p_submission_id, p_post_id, p_social_account_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- STALE REOPEN: a newer submission of the same draft owns the destination.
  IF EXISTS (
    SELECT 1 FROM public.tiktok_review_submissions newer
     WHERE newer.draft_id = v_submission.draft_id
       AND newer.user_id = v_submission.user_id
       AND (newer.revision > v_submission.revision
            OR (newer.revision = v_submission.revision AND newer.created_at > v_submission.created_at))
  ) THEN
    RETURN jsonb_build_object('settled', false, 'reason', 'submission_superseded');
  END IF;

  IF v_submission.provider_publish_id IS DISTINCT FROM p_publish_id THEN
    RETURN jsonb_build_object('settled', false, 'reason', 'submission_publish_id_mismatch');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.social_accounts a
     WHERE a.id = p_social_account_id
       AND a.user_id = v_post.user_id
       AND a.platform = 'tiktok'
  ) THEN
    RAISE EXCEPTION
      'settle_tiktok_orphan_publish: account % is not a TikTok account of the owner of post % (pairing refused)',
      p_social_account_id, p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT * INTO v_existing
    FROM public.platform_posts pp
   WHERE pp.post_id = p_post_id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
   ORDER BY pp.created_at DESC
   LIMIT 1
     FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'settled', false,
      'reason', 'target_exists',
      'platform_post_id', v_existing.id,
      'status', v_existing.status
    );
  END IF;

  RETURN public.partner_settle_platform_post(
    NULL,
    p_post_id,
    p_social_account_id,
    'tiktok',
    p_status,
    p_provider_post_id,
    p_provider_post_url,
    p_error_message,
    jsonb_build_object('tiktok_publish_id', p_publish_id, 'reconciled_by', 'tiktok-review')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_tiktok_orphan_publish(uuid, uuid, uuid, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_tiktok_orphan_publish(uuid, uuid, uuid, text, text, text, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
