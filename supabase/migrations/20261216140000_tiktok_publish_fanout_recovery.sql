-- TikTok direct post: the fan-out recovery a dead worker leaves behind, the
-- sweep that must never offer a retry for it, and the admission scope that
-- must come from the database.
--
-- WHY A THIRD FILE. 20261216130000 closed the admission and settlement
-- contract, and three defects survived in it. All three were reproduced
-- against the real migrations on 77bdb9c6:
--
--   1. AN EARLY SUCCESS AND A DEAD WORKER LEAVE THE POST TO THE GENERIC
--      SWEEP. A signed webhook settles the TikTok row while the worker is
--      still alive; the worker dies before it closes the fan-out; the row is
--      terminal, so neither publish claim ever returns it again; and
--      sweep_stale_processing_posts then writes "Publishing was interrupted
--      before it finished. Safe to retry." for the sibling that has no row,
--      closes the parent without a ready candidate, and the pending notice is
--      lost. The sweep runs BEFORE the TikTok cron, so ordering the work
--      cannot fix it: the protection has to be in the SQL, and the recovery
--      has to be claimable on its own.
--   2. recover_tiktok_publish_fanout ECHOED ITS ROW ARGUMENT WITHOUT
--      VERIFYING IT. Any uuid - a row of another post, another owner, another
--      attempt - closed a live scope and terminalised a destination.
--   3. record_tiktok_publish_attempt FELL BACK TO THE CALLER'S SCOPE. With no
--      durable enrolment, a caller could name an account the post never
--      selected and record an attempt for it.
--
-- Design decisions remain those of
-- docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
-- §12. Nothing here changes an existing behaviour for a post that carries no
-- durable TikTok attempt.
--
-- ADDITIVE IN EFFECT. Two functions are re-declared with their bodies
-- unchanged except for the new rule (sweep_stale_processing_posts and
-- restore_legacy_pending_post), and every grant is repeated verbatim.

-- ---------------------------------------------------------------------------
-- 1. The fan-out recovery, with the result it answers for VERIFIED (blocker 2).
--
-- p_platform_post_id is no longer an echo. It has to be a real durable TikTok
-- result row that belongs to this post, to this owner, to the attempt the
-- candidate enrolled and to the content and target scope of that attempt. A
-- row of another post, another owner or another attempt is refused BEFORE
-- anything is written.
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
  v_row       public.platform_posts%ROWTYPE;
  v_candidate jsonb;
  v_attempt   timestamptz;
  v_content   jsonb;
  v_targets   uuid[];
  v_retained  uuid[];
  v_rows      uuid[];
  v_unknown   uuid[] := ARRAY[]::uuid[];
  v_removed   uuid[] := ARRAY[]::uuid[];
  v_blocked   uuid[] := ARRAY[]::uuid[];
  v_active    uuid[] := ARRAY[]::uuid[];
  v_platform  text;
  v_new_row   uuid;
  v_closed    jsonb;
  v_reason    text;
  r_target    record;
BEGIN
  IF p_post_id IS NULL THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'invalid_arguments');
  END IF;

  IF p_platform_post_id IS NULL THEN
    -- The recovery answers for ONE result row. Without it nothing is provable
    -- and nothing is written.
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_required');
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

  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_targets
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;
  -- close_post_fanout compares the retained ids as text-sorted arrays, so the
  -- order read here has to be that order and not the stored one.
  SELECT coalesce(array_agg(x::uuid ORDER BY x::text), ARRAY[]::uuid[]) INTO v_retained
    FROM jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids') x;
  IF cardinality(v_targets) = 0 THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'no_target_scope');
  END IF;

  -- THE RESULT THIS RECOVERY ANSWERS FOR. Every check runs under the parent
  -- lock, before a single row is written.
  SELECT * INTO v_row
    FROM public.platform_posts pp
   WHERE pp.id = p_platform_post_id
     FOR UPDATE;

  IF NOT FOUND OR v_row.platform IS DISTINCT FROM 'tiktok'
     OR v_row.post_id IS DISTINCT FROM p_post_id THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_not_found');
  END IF;

  IF jsonb_typeof(v_row.response_data -> 'tiktok_attempt') IS DISTINCT FROM 'object' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_not_durable');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.social_accounts a
     WHERE a.id = v_row.social_account_id
       AND a.user_id = v_post.user_id
       AND a.platform = 'tiktok'
  ) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_foreign');
  END IF;

  IF public.youtube_upload_safe_timestamptz(v_row.response_data #>> '{tiktok_attempt,attempt_started_at}')
     IS DISTINCT FROM v_attempt THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_stale');
  END IF;

  IF (v_row.response_data #>> '{tiktok_attempt,content_hash}') IS DISTINCT FROM md5(v_content::text) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_content_mismatch');
  END IF;

  IF NOT (v_row.social_account_id = ANY(v_targets)) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_out_of_scope');
  END IF;

  IF coalesce((v_candidate ->> 'consumed')::boolean, false) THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'candidate_already_consumed');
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
      'quiet_after', v_post.processing_started_at + public.tiktok_publish_attempt_quiet_after(),
      'platform_post_id', p_platform_post_id
    );
  END IF;
  IF (v_candidate ->> 'fanout_closed') = 'true' THEN
    -- The fan-out was closed and the parent was put back into processing
    -- afterwards (a restore of the SAME attempt). The frozen scope is closed
    -- again, so a notice that was pending is neither lost nor duplicated: the
    -- closure rolls the parent up only when every row of that scope is
    -- terminal, and a consumed candidate is refused above.
    v_closed := public.close_post_fanout(
      v_post.id,
      v_attempt,
      v_candidate -> 'content_fence',
      ARRAY(SELECT jsonb_array_elements_text(v_candidate -> 'exact_platform_post_ids')::uuid),
      ARRAY(SELECT jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids')::uuid)
    );
    RETURN jsonb_build_object(
      'recovered', coalesce((v_closed ->> 'closed')::boolean, false),
      'reason', coalesce(v_closed ->> 'error', 'reclosed'),
      'closed', v_closed,
      'unknown_account_ids', '[]'::jsonb,
      'platform_post_id', p_platform_post_id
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

      -- A destination that already holds a PROVIDER SESSION is carried by its
      -- own recovery. Terminalising it here would settle an upload that may
      -- still produce its result row.
      IF EXISTS (
        SELECT 1 FROM public.youtube_upload_sessions ys
         WHERE ys.post_id = v_post.id
           AND (ys.social_account_id = r_target.account_id OR ys.social_account_id IS NULL)
      ) THEN
        v_active := array_append(v_active, r_target.account_id);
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

  IF cardinality(v_blocked) > 0 OR cardinality(v_active) > 0 THEN
    v_reason := CASE WHEN cardinality(v_blocked) > 0 THEN 'foreign_attempt_pending'
                     ELSE 'active_provider_session' END;
    IF (v_candidate ->> 'fanout_state') IS DISTINCT FROM 'tiktok_' || v_reason THEN
      v_candidate := v_candidate || jsonb_build_object(
        'fanout_state', 'tiktok_' || v_reason,
        'fanout_blocked_account_ids', to_jsonb(v_blocked || v_active),
        'fanout_recovered_at', now(),
        'fanout_recovery_reason', CASE
          WHEN cardinality(v_blocked) > 0
            THEN 'these destinations still hold a pending row of another attempt, so their scope is not closed here'
          ELSE 'these destinations already hold a provider session, so their outcome belongs to that recovery'
        END
      );
      UPDATE public.posts
         SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
       WHERE id = v_post.id;
    END IF;
    RETURN jsonb_build_object(
      'recovered', false,
      'reason', v_reason,
      'blocked_account_ids', to_jsonb(v_blocked),
      'active_account_ids', to_jsonb(v_active),
      'platform_post_id', p_platform_post_id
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
  'registration and the closure. It answers for ONE verified durable result '
  'row of the same post, owner, attempt and scope. A destination without a '
  'result row has an UNKNOWN outcome, so it is terminalised with a '
  'non-retryable reason; a destination that still holds a pending row of '
  'another attempt or a provider session is refused. Nothing is replayed.';

REVOKE ALL ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The fan-out work as a claim of its own (blocker 1).
--
-- The publish claims only hand out rows that still need evidence, so a row an
-- early webhook already settled is invisible to them - and the post waits for
-- a closure that died with the worker. This claim hands out exactly that
-- work: a post that is still `processing`, whose candidate belongs to the
-- current attempt and is not closed, that is past the quiet boundary, and
-- that owns a durable TikTok attempt row of that attempt, WHATEVER the row's
-- status is. It makes no provider call and needs no token, so a failing or
-- unreachable provider cannot starve it.
--
-- The lease is separate from the polling lease on purpose: fan-out work must
-- not be able to starve the polling of a row that still needs evidence.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_tiktok_publish_fanout_work(
  p_limit integer DEFAULT 5,
  p_lease interval DEFAULT interval '2 minutes'
)
RETURNS TABLE (
  platform_post_id   uuid,
  post_id            uuid,
  social_account_id  uuid,
  publish_id         text,
  lease_token        uuid,
  attempt_started_at timestamptz,
  row_status         text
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
       AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
       AND NOT (pp.response_data ? 'deferred')
       AND a.user_id = p.user_id
       AND a.platform = 'tiktok'
       AND p.status = 'processing'
       AND p.processing_started_at IS NOT NULL
       AND p.processing_started_at + public.tiktok_publish_attempt_quiet_after() <= now()
       AND p.metadata ? 'legacy_notification_candidate'
       AND public.youtube_upload_safe_timestamptz(p.metadata #>> '{legacy_notification_candidate,attempt_started_at}')
           IS NOT DISTINCT FROM p.processing_started_at
       AND (
         (p.metadata #>> '{legacy_notification_candidate,fanout_closed}') IS DISTINCT FROM 'true'
         OR (
           -- A closed fan-out whose parent was put back into `processing` by a
           -- restore of the SAME attempt still needs one more look: the pending
           -- notice must not be lost with the parent.
           (p.metadata #>> '{legacy_notification_candidate,fanout_closed}') = 'true'
           AND NOT EXISTS (
             SELECT 1 FROM public.platform_posts pp2
              WHERE pp2.post_id = p.id AND pp2.status = 'pending'
           )
         )
       )
       AND coalesce((p.metadata #>> '{legacy_notification_candidate,consumed}')::boolean, false) = false
       AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}')
           IS NOT DISTINCT FROM p.processing_started_at
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_claimed_until}'),
                    '-infinity'::timestamptz) <= now()
     ORDER BY p.processing_started_at, pp.created_at
     LIMIT v_limit
       FOR UPDATE OF pp SKIP LOCKED
  )
  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'fanout_claimed_until', now() + v_lease,
             'fanout_lease_token', gen_random_uuid()
           ),
           true)
    FROM due
   WHERE pp.id = due.id
   RETURNING
     pp.id,
     pp.post_id,
     pp.social_account_id,
     pp.response_data ->> 'tiktok_publish_id',
     (pp.response_data #>> '{tiktok_attempt,fanout_lease_token}')::uuid,
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}'),
     pp.status;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_fanout_work(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_fanout_work(integer, interval)
  TO service_role;

CREATE OR REPLACE FUNCTION public.release_tiktok_publish_fanout_claim(
  p_platform_post_id uuid,
  p_lease_token      uuid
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
             'fanout_claimed_until', NULL,
             'fanout_lease_token', NULL
           ),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
     AND pp.response_data #>> '{tiktok_attempt,fanout_lease_token}' = p_lease_token::text
     AND p.id = pp.post_id
     AND a.id = pp.social_account_id
     AND a.user_id = p.user_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.release_tiktok_publish_fanout_claim(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_tiktok_publish_fanout_claim(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. The admission scope comes from the DATABASE (blocker 3).
--
-- The intended scope of an attempt is, in order:
--   1. the durable scope the enrolment wrote for THIS attempt
--      (posts.metadata.attempt_target_account_ids with a matching
--      attempt_started_at) - it is what the fan-out closure will use;
--   2. otherwise the post's own selection
--      (posts.metadata.selected_account_ids);
--   3. otherwise nothing is provable and the attempt is refused.
--
-- A caller-supplied scope may only AGREE with it. A caller that names an
-- account the post never selected cannot record an attempt for it, and an
-- array that holds NULL or a value that is not a uuid is refused instead of
-- being silently reduced.
--
-- The account identity is no longer optional either: the row has to carry a
-- TikTok identity and the caller has to name the one it validated before
-- video/init.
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
  v_scope     uuid[];
  v_source    text;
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

  -- THE IDENTITY. An account whose TikTok identity is unknown cannot be
  -- proven to be the one the attempt is for, and a caller that names no
  -- identity has verified nothing.
  IF v_account.platform_user_id IS NULL OR btrim(v_account.platform_user_id) = '' THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'account_identity_missing');
  END IF;

  IF p_expected_account_platform_user_id IS NULL
     OR btrim(p_expected_account_platform_user_id) = '' THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'account_identity_unverified');
  END IF;

  IF v_account.platform_user_id IS DISTINCT FROM p_expected_account_platform_user_id THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'account_binding_changed');
  END IF;

  -- The attempt fence. It runs BEFORE the replay, so a superseded worker that
  -- replays its own publish id gets no row back and no authority to upload.
  IF v_post.status IS DISTINCT FROM 'processing'
     OR v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'attempt_changed');
  END IF;

  IF NOT ('tiktok' = ANY(coalesce(v_post.platforms, ARRAY[]::text[]))) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'target_not_intended');
  END IF;

  -- THE INTENDED SCOPE, READ FROM THE DATABASE.
  IF (v_post.metadata ->> 'attempt_started_at') IS NOT NULL
     AND public.youtube_upload_safe_timestamptz(v_post.metadata ->> 'attempt_started_at')
         IS NOT DISTINCT FROM p_expected_processing_started_at
     AND jsonb_typeof(v_post.metadata -> 'attempt_target_account_ids') = 'array'
     AND jsonb_array_length(v_post.metadata -> 'attempt_target_account_ids') > 0 THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(v_post.metadata -> 'attempt_target_account_ids') x
       WHERE x IS NULL
          OR btrim(x) !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    ) THEN
      RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_invalid');
    END IF;
    SELECT coalesce(array_agg(x::uuid ORDER BY x), ARRAY[]::uuid[]) INTO v_targets
      FROM jsonb_array_elements_text(v_post.metadata -> 'attempt_target_account_ids') x;
    v_source := 'attempt';
  ELSIF jsonb_typeof(v_post.metadata -> 'selected_account_ids') = 'array'
        AND jsonb_array_length(v_post.metadata -> 'selected_account_ids') > 0 THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(v_post.metadata -> 'selected_account_ids') x
       WHERE x IS NULL
          OR btrim(x) !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    ) THEN
      RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_invalid');
    END IF;
    SELECT coalesce(array_agg(x::uuid ORDER BY x), ARRAY[]::uuid[]) INTO v_targets
      FROM jsonb_array_elements_text(v_post.metadata -> 'selected_account_ids') x;
    v_source := 'selection';
  ELSE
    -- No durable scope and no selection: the caller is the only source of a
    -- scope, and a caller is not an authority.
    RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_unverifiable');
  END IF;

  IF NOT (p_social_account_id = ANY(v_targets)) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_mismatch',
                              'scope_source', v_source);
  END IF;

  IF p_expected_target_account_ids IS NOT NULL THEN
    SELECT coalesce(array_agg(x ORDER BY x), ARRAY[]::uuid[]) INTO v_scope
      FROM unnest(p_expected_target_account_ids) x;
    IF v_scope IS DISTINCT FROM v_targets THEN
      RETURN jsonb_build_object('recorded', false, 'reason', 'target_scope_mismatch',
                                'scope_source', v_source);
    END IF;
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
    'version', 3,
    'attempt_started_at', p_expected_processing_started_at,
    'recorded_at', v_now,
    'content_hash', md5(v_content::text),
    'target_account_ids', to_jsonb(v_targets),
    'scope_source', v_source,
    'account_platform_user_id', v_account.platform_user_id,
    -- The handle the URL of this attempt is built from. A re-bound account
    -- must never move a historical result's URL to another identity.
    'account_platform_username', v_account.platform_username,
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
    'last_event_check_at', NULL,
    'fanout_claimed_until', NULL,
    'fanout_lease_token', NULL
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
-- 4. The generic sweep must never offer a retry for a TikTok attempt.
--
-- The body is the one of 20261118120000_youtube_resumable_upload_sessions.sql
-- with ONE rule added: a post that owns a durable TikTok attempt row of its
-- CURRENT attempt is handed to recover_tiktok_publish_fanout and is left
-- alone. The sweep may not write a "Safe to retry" row for a destination of
-- such an attempt - that destination may already have been published to - and
-- it may not close the parent without the notification candidate the attempt
-- enrolled.
--
-- The sweep runs BEFORE the TikTok cron, so this is the path that has to be
-- right when the cron is late, backed up, failing or racing: the recovery it
-- calls makes no provider call and needs no token.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sweep_stale_processing_posts(
  p_older_than interval DEFAULT interval '20 minutes'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post      record;
  v_account   record;
  v_posts     integer := 0;
  v_rows      integer := 0;
  v_succeeded integer;
  v_tiktok    uuid;
  v_message   constant text := 'Publishing was interrupted before it finished. Safe to retry.';
BEGIN
  FOR v_post IN
    SELECT p.id, p.user_id, p.metadata, p.processing_started_at
      FROM public.posts p
     WHERE p.status = 'processing'
       AND p.processing_started_at < now() - p_older_than
       AND NOT EXISTS (
         SELECT 1 FROM public.platform_posts pp
          WHERE pp.post_id = p.id AND pp.status = 'pending'
       )
       -- A YouTube upload that is still open is being carried on by the
       -- continuation. Sweeping it here would offer a retry for an upload
       -- whose provider session may already hold a video.
       AND NOT EXISTS (
         SELECT 1 FROM public.youtube_upload_sessions ys
          WHERE ys.post_id = p.id AND ys.state = 'open'
       )
     ORDER BY p.processing_started_at
     LIMIT 50
     FOR UPDATE SKIP LOCKED
  LOOP
    -- A post that owns a durable TikTok attempt of its CURRENT attempt is not
    -- this sweep's business. Its fan-out may still be open, and an unknown
    -- destination of that attempt must never be offered a retry.
    SELECT pp.id INTO v_tiktok
      FROM public.platform_posts pp
      JOIN public.social_accounts a ON a.id = pp.social_account_id
     WHERE pp.post_id = v_post.id
       AND pp.platform = 'tiktok'
       AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
       AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}')
           IS NOT DISTINCT FROM v_post.processing_started_at
       AND a.user_id = v_post.user_id
     ORDER BY pp.created_at
     LIMIT 1
       FOR UPDATE OF pp;

    IF v_tiktok IS NOT NULL THEN
      PERFORM public.recover_tiktok_publish_fanout(v_post.id, v_tiktok);
      CONTINUE;
    END IF;

    v_posts := v_posts + 1;

    FOR v_account IN
      SELECT a.id, a.platform
        FROM public.social_accounts a
       WHERE jsonb_typeof(v_post.metadata -> 'selected_account_ids') = 'array'
         AND a.id::text IN (SELECT jsonb_array_elements_text(v_post.metadata -> 'selected_account_ids'))
         AND a.user_id = v_post.user_id
         AND NOT EXISTS (
           SELECT 1 FROM public.platform_posts pp
            WHERE pp.post_id = v_post.id AND pp.social_account_id = a.id
         )
    LOOP
      -- A destination of a post with a YouTube upload has an AMBIGUOUS outcome.
      --
      -- The platforms that are not YouTube write their result row AFTER the
      -- provider call, so an absent row does not prove that the destination
      -- never started: the provider call may have succeeded and the receipt
      -- may have been lost with the worker. A row that says "Safe to retry"
      -- would therefore offer a retry that can publish a second time.
      --
      -- Such a destination is closed with the same non-retryable reason the
      -- durable recovery uses, so the two paths agree and neither of them can
      -- publish twice. The parent is still rolled up below, so the post
      -- reaches a finite outcome either way.
      IF EXISTS (
        SELECT 1 FROM public.youtube_upload_sessions ys
         WHERE ys.post_id = v_post.id
      ) THEN
        PERFORM public.partner_close_ambiguous_destination(v_post.id, v_account.id, v_account.platform);
      ELSE
        PERFORM public.partner_settle_platform_post(
          NULL, v_post.id, v_account.id, v_account.platform, 'failed',
          NULL, NULL, v_message, jsonb_build_object('swept_at', now())
        );
      END IF;
      v_rows := v_rows + 1;
    END LOOP;

    SELECT count(*) FILTER (WHERE status = 'success')
      INTO v_succeeded
      FROM public.platform_posts WHERE post_id = v_post.id;

    UPDATE public.posts
       SET status    = CASE WHEN v_succeeded > 0 THEN 'completed' ELSE 'failed' END,
           posted_at = CASE WHEN v_succeeded > 0 THEN coalesce(posted_at, now()) ELSE posted_at END
     WHERE id = v_post.id AND status = 'processing';
  END LOOP;

  RETURN jsonb_build_object('posts', v_posts, 'rows_failed', v_rows);
END;
$$;

COMMENT ON FUNCTION public.sweep_stale_processing_posts(interval) IS
  'Marks the posts that have been processing for too long as failed. A post '
  'with an open YouTube upload session is left alone: the continuation carries '
  'the upload on, and a sweep would offer a retry for an upload whose '
  'provider session may already hold a video. A destination of a post with a '
  'YouTube upload is closed with a non-retryable reason instead of a retry '
  'offer, because its outcome is ambiguous. A post that owns a durable TikTok '
  'attempt of its current attempt is handed to the TikTok fan-out recovery '
  'and is never swept: its unknown destinations must not be offered a retry, '
  'and its notification candidate must not be lost.';

REVOKE ALL ON FUNCTION public.sweep_stale_processing_posts(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_stale_processing_posts(interval) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. A restore of the SAME attempt keeps the notification candidate.
--
-- restore_legacy_pending_post puts a rolled-up parent back into `processing`,
-- and the cancellation trigger strips the candidate whose status no longer
-- matches - which loses a PENDING notice and RESETS an already consumed one.
-- For a durable TikTok attempt, preserve the pending candidate so recovery
-- can close its scope again. A delivered final notice ends that attempt.
--
-- Every other post keeps the behaviour of 20261117120000 exactly.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.restore_legacy_pending_post(
  p_post_id uuid,
  p_expected_processing_started_at timestamptz,
  p_expected_content jsonb,
  p_has_success boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_content jsonb;
  v_candidate jsonb;
  v_keep boolean := false;
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'not_found');
  END IF;

  v_content := public.tiktok_publish_canonical_content(v_post);

  IF p_expected_processing_started_at IS NULL THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'invalid_arguments', 'current_status', v_post.status);
  END IF;
  IF v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'attempt_mismatch', 'current_status', v_post.status);
  END IF;
  IF v_content IS DISTINCT FROM jsonb_set(p_expected_content, '{metadata}',
       public.normalize_threads_internal_metadata(p_expected_content -> 'metadata'), true) THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'content_mismatch', 'current_status', v_post.status);
  END IF;

  IF v_post.status = 'processing' AND v_post.processing_started_at IS NOT DISTINCT FROM p_expected_processing_started_at THEN
    IF p_has_success AND v_post.posted_at IS NULL THEN
      UPDATE public.posts
         SET posted_at = now()
       WHERE id = p_post_id;
    END IF;
    RETURN jsonb_build_object('restored', true, 'status', 'processing', 'already_processing', true);
  END IF;


  IF v_post.status NOT IN ('completed', 'failed') THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'status_ineligible', 'current_status', v_post.status);
  END IF;

  IF NOT (v_post.metadata ? 'settlement_rollup_at') THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'missing_rollup_provenance', 'current_status', v_post.status);
  END IF;

  IF (v_post.metadata ->> 'settlement_rollup_processing_started_at')::timestamptz IS DISTINCT FROM p_expected_processing_started_at
     OR (v_post.metadata ->> 'settlement_rollup_at')::timestamptz < p_expected_processing_started_at
     OR (v_post.metadata ->> 'settlement_rollup_status') IS DISTINCT FROM v_post.status THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'rollup_attempt_mismatch', 'current_status', v_post.status);
  END IF;

  -- The candidate is read BEFORE the status changes, because the cancellation
  -- trigger strips it from the row it is about to write.
  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NOT NULL THEN
    v_keep := EXISTS (
      SELECT 1
        FROM public.platform_posts pp
        JOIN public.social_accounts a ON a.id = pp.social_account_id
       WHERE pp.post_id = p_post_id
         AND pp.platform = 'tiktok'
         AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
         AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}')
             IS NOT DISTINCT FROM p_expected_processing_started_at
         AND a.user_id = v_post.user_id
    );
  END IF;

  IF v_keep AND v_candidate ->> 'consumed' = 'true'
     AND public.youtube_upload_safe_timestamptz(v_candidate ->> 'attempt_started_at') = p_expected_processing_started_at THEN
    RETURN jsonb_build_object('restored', false, 'reason', 'candidate_already_consumed',
                              'current_status', v_post.status);
  END IF;

  UPDATE public.posts
     SET status = 'processing',
         posted_at = CASE WHEN p_has_success THEN coalesce(v_post.posted_at, now()) ELSE v_post.posted_at END
   WHERE id = p_post_id;

  IF v_keep THEN
    -- Keep the pending notice for fan-out recovery.
    UPDATE public.posts
       SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
     WHERE id = p_post_id
       AND NOT (metadata ? 'legacy_notification_candidate');
  END IF;

  RETURN jsonb_build_object('restored', true, 'status', 'processing', 'prior_status', v_post.status);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_legacy_pending_post(uuid, timestamptz, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_legacy_pending_post(uuid, timestamptz, jsonb, boolean) TO service_role;

-- ---------------------------------------------------------------------------
-- 6. The digest is timezone-stable and honestly volatile.
--
-- jsonb_build_object renders a timestamptz with the SESSION TimeZone, so the
-- text of the canonical content - and therefore its md5 - moved with the
-- session that built it. A digest written by one session and compared by
-- another could differ for no reason at all, and an IMMUTABLE function whose
-- result depends on a GUC is a lie the planner is allowed to believe.
--
-- The GUC is pinned inside the function, which makes the output independent
-- of the caller, and the volatility is STABLE: the function reads no table
-- but it does depend on a setting and on the row it is handed.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_publish_canonical_content(p_post public.posts)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
SET TimeZone = 'UTC'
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
  'The canonical content shape of a post, the one close_post_fanout builds, '
  'rendered with TimeZone=UTC so its md5 does not move with the session. The '
  'durable TikTok attempt stores only that md5.';

REVOKE ALL ON FUNCTION public.tiktok_publish_canonical_content(public.posts)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_publish_canonical_content(public.posts)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. A hand-back that made NO provider call must not look like a check.
--
-- An exhausted budget and a missing token stop a row BEFORE the provider is
-- called. Counting them as checks would inflate the stored check count, move
-- last_check_at (which is what reopens a token that answered invalid) and
-- overwrite the observation that keeps that token from being polled again - so
-- a budget that is merely exhausted could reopen unlimited polling.
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text);

CREATE OR REPLACE FUNCTION public.reschedule_tiktok_publish_check(
  p_platform_post_id uuid,
  p_lease_token      uuid,
  p_next_check_at    timestamptz,
  p_observation      text,
  p_check_performed  boolean DEFAULT true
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
           (pp.response_data -> 'tiktok_attempt') || (
             CASE WHEN coalesce(p_check_performed, true)
               THEN jsonb_build_object(
                 'next_check_at', v_next,
                 'claimed_until', NULL,
                 'lease_token', NULL,
                 'checks', coalesce(
                   CASE WHEN pp.response_data #>> '{tiktok_attempt,checks}' ~ '^[0-9]{1,9}$'
                        THEN (pp.response_data #>> '{tiktok_attempt,checks}')::integer END,
                   0) + 1,
                 'last_check_at', now(),
                 'last_observation', left(coalesce(p_observation, ''), 200)
               )
               ELSE jsonb_build_object(
                 'next_check_at', v_next,
                 'claimed_until', NULL,
                 'lease_token', NULL
               )
             END),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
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

REVOKE ALL ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text, boolean)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 8. The claims hand out only rows they can act on, and hand them out fairly.
--
-- A row whose document does not carry a publish id or an attempt instant can
-- never be matched to saved evidence and can never be handed back, so it would
-- sit at the head of the oldest-first claim for ever and starve every row
-- behind it. Such a row is not claimed at all.
--
-- The order is the due time, not the creation time: a row that keeps failing
-- is handed back with a later next check, so it moves to the back instead of
-- occupying the first slots of every batch.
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
       AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
       AND NOT (pp.response_data ? 'deferred')
       AND coalesce(btrim(pp.response_data ->> 'tiktok_publish_id'), '') <> ''
       AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}') IS NOT NULL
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
     ORDER BY coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_check_at}'),
                       pp.created_at),
              pp.created_at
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
       AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
       AND NOT (pp.response_data ? 'deferred')
       AND coalesce(btrim(pp.response_data ->> 'tiktok_publish_id'), '') <> ''
       AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}') IS NOT NULL
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                    '-infinity'::timestamptz) <= now()
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_event_check_at}'),
                    '-infinity'::timestamptz) <= now()
       AND a.user_id = p.user_id
       AND a.platform = 'tiktok'
       AND (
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
     ) DESC,
     coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_event_check_at}'),
              pp.created_at),
     pp.created_at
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
-- 9. A terminal row answers with its stored winner, whatever the caller's
--    lease says.
--
-- A webhook that settles a row while a recovery pass holds the lease leaves
-- the pass with a lease that no longer matches anything. Answering that with
-- "stale lease" would report a failure for a row that is already settled and
-- would hide the winner; the terminal branch therefore runs FIRST. The lease
-- fence still protects the rows that can still be written.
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

  -- ONE UNIQUELY MATCHED ATTEMPT.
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

  -- THE LIVE OWNER. An account that changed hands is not this post's business,
  -- whatever the attempt recorded when it was admitted.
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

  -- Already terminal: read the stored winner, WHATEVER the caller's lease says.
  -- A later public id enriches a stored success and nothing else; a
  -- contradicting outcome changes nothing.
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

  -- The stored document is the base: a caller-supplied document adds to it and
  -- never drops the keys the row already carries.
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
  -- `completed`, `failed` or was cancelled keeps its own outcome.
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

NOTIFY pgrst, 'reload schema';
