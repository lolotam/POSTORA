-- TikTok direct post: the fan-out preflight, the fan-out rotation and the
-- identity a poll is allowed to use.
--
-- WHY A FOURTH FILE. Three defects survived 20261216140000:
--
--   1. THE RECOVERY WROTE BEFORE IT KNEW. It walked the destinations and
--      called partner_close_ambiguous_destination inside the same loop that
--      discovers a blocked destination, so a refusal could already have
--      written a result row, emitted a partner event and readied a
--      notification. The whole target set is now classified under the locks
--      already held, and a refusal writes NOTHING.
--   2. THE FAN-OUT QUEUE COULD STRAND EVERY LATER ATTEMPT. A refused claim was
--      released by clearing its lease, so the same oldest five rows came back
--      on every pass and nothing behind them was ever reached. A release now
--      moves a next-clock forward under a CAS on the LIVE lease, and the claim
--      orders by that clock.
--   3. A POLL READ THE CREDENTIAL BY ACCOUNT ID ALONE. Between the claim and
--      the read the account could be re-bound, disconnected or handed to
--      another owner, and the pass would have queried with whatever it found.
--      The claim now carries the owner and the frozen identity, and the read
--      enforces both in the same statement as the token.
--
-- ADDITIVE IN EFFECT. Every function is re-declared with its body changed only
-- where one of the three rules applies, and every grant is repeated verbatim.

-- ---------------------------------------------------------------------------
-- 1. The fan-out recovery: classify everything first, write only when the
--    whole target set is writable.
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
  v_writable  uuid[] := ARRAY[]::uuid[];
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
    RETURN jsonb_build_object('recovered', false, 'reason', 'result_required');
  END IF;

  -- Parent lock first.
  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'post_not_found');
  END IF;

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

  SELECT coalesce(array_agg(DISTINCT x::uuid), ARRAY[]::uuid[]) INTO v_targets
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;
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

  -- THE QUIESCENCE BOUNDARY. A refusal writes nothing at all: the fan-out
  -- claim rotates the row with its own clock.
  IF v_post.processing_started_at IS NOT NULL
     AND now() < v_post.processing_started_at + public.tiktok_publish_attempt_quiet_after() THEN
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
    -- again, so a notice that was pending is neither lost nor duplicated.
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

  -- THE PREFLIGHT. Every destination is classified under the locks already
  -- held. NOTHING is written here: a refusal has to leave no result row, no
  -- partner event, no notification and no parent roll-up behind it.
  FOR r_target IN SELECT unnest(v_targets) AS account_id LOOP
    IF EXISTS (
      SELECT 1 FROM public.platform_posts pp
       WHERE pp.id = ANY(v_rows) AND pp.social_account_id = r_target.account_id
    ) THEN
      CONTINUE;
    END IF;

    -- A destination whose only rows belong to ANOTHER attempt and are still
    -- pending is not this attempt's business.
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
    -- own recovery, whatever state that session is in: terminalising it here
    -- would settle an upload that may still produce its result row.
    IF EXISTS (
      SELECT 1 FROM public.youtube_upload_sessions ys
       WHERE ys.post_id = v_post.id
         AND (ys.social_account_id = r_target.account_id OR ys.social_account_id IS NULL)
    ) THEN
      v_active := array_append(v_active, r_target.account_id);
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.social_accounts sa
       WHERE sa.id = r_target.account_id AND sa.user_id = v_post.user_id
    ) THEN
      -- The account is gone or belongs to somebody else. It cannot be
      -- published to, so it leaves the scope in this transaction.
      v_removed := array_append(v_removed, r_target.account_id);
      v_unknown := array_append(v_unknown, r_target.account_id);
      CONTINUE;
    END IF;

    v_unknown := array_append(v_unknown, r_target.account_id);
    v_writable := array_append(v_writable, r_target.account_id);
  END LOOP;

  IF cardinality(v_blocked) > 0 OR cardinality(v_active) > 0 THEN
    v_reason := CASE WHEN cardinality(v_blocked) > 0 THEN 'foreign_attempt_pending'
                     ELSE 'active_provider_session' END;
    RETURN jsonb_build_object(
      'recovered', false,
      'reason', v_reason,
      'blocked_account_ids', to_jsonb(v_blocked),
      'active_account_ids', to_jsonb(v_active),
      'platform_post_id', p_platform_post_id
    );
  END IF;

  -- THE WRITE PHASE. Only now, and exactly once per destination.
  FOR r_target IN SELECT unnest(v_writable) AS account_id LOOP
    SELECT sa.platform INTO v_platform
      FROM public.social_accounts sa
     WHERE sa.id = r_target.account_id
       AND sa.user_id = v_post.user_id;

    IF v_platform IS NULL THEN
      CONTINUE;
    END IF;

    v_new_row := public.partner_close_ambiguous_destination(v_post.id, r_target.account_id, v_platform);
    IF v_new_row IS NOT NULL THEN
      v_rows := array_append(v_rows, v_new_row);
    END IF;
  END LOOP;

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
  'row, classifies the whole target set before it writes anything, and a '
  'refusal leaves no result row, partner event, notification or roll-up.';

REVOKE ALL ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_tiktok_publish_fanout(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The fan-out queue rotates.
--
-- A claim that is released without a next clock comes back on the very next
-- pass, so the oldest five rows would occupy every slot for ever and nothing
-- behind them would ever be reached. The release therefore moves a bounded
-- next clock forward, counts the attempt and stores the reason - and it only
-- does so under a CAS on the LIVE lease, so a release that lost its claim
-- cannot touch the claim that replaced it.
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.release_tiktok_publish_fanout_claim(uuid, uuid);

CREATE OR REPLACE FUNCTION public.release_tiktok_publish_fanout_claim(
  p_platform_post_id uuid,
  p_lease_token      uuid,
  p_next_check_at    timestamptz DEFAULT NULL,
  p_reason           text DEFAULT NULL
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
                     least(coalesce(p_next_check_at, now() + interval '1 minute'),
                           now() + interval '1 hour'));

  UPDATE public.platform_posts pp
     SET response_data = jsonb_set(
           pp.response_data,
           '{tiktok_attempt}',
           (pp.response_data -> 'tiktok_attempt') || jsonb_build_object(
             'fanout_claimed_until', NULL,
             'fanout_lease_token', NULL,
             'fanout_next_check_at', v_next,
             'fanout_checks', coalesce(
               CASE WHEN pp.response_data #>> '{tiktok_attempt,fanout_checks}' ~ '^[0-9]{1,9}$'
                    THEN (pp.response_data #>> '{tiktok_attempt,fanout_checks}')::integer END,
               0) + 1,
             'fanout_last_reason', left(coalesce(p_reason, ''), 200),
             'fanout_last_check_at', now()
           ),
           true)
    FROM public.posts p, public.social_accounts a
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
     AND pp.response_data #>> '{tiktok_attempt,fanout_lease_token}' = p_lease_token::text
     AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_claimed_until}'),
                  '-infinity'::timestamptz) > now()
     AND p.id = pp.post_id
     AND a.id = pp.social_account_id
     AND a.user_id = p.user_id;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.release_tiktok_publish_fanout_claim(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_tiktok_publish_fanout_claim(uuid, uuid, timestamptz, text)
  TO service_role;

DROP FUNCTION IF EXISTS public.claim_tiktok_publish_fanout_work(integer, interval);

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
  row_status         text,
  fanout_checks      integer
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
           -- A closed fan-out whose parent was put back into processing by a
           -- restore of the SAME attempt still needs one more look.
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
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_next_check_at}'),
                    '-infinity'::timestamptz) <= now()
     ORDER BY coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_next_check_at}'),
                       p.processing_started_at),
              p.processing_started_at,
              pp.created_at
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
     pp.status,
     coalesce(
       CASE WHEN pp.response_data #>> '{tiktok_attempt,fanout_checks}' ~ '^[0-9]{1,9}$'
            THEN (pp.response_data #>> '{tiktok_attempt,fanout_checks}')::integer END,
       0);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_fanout_work(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_fanout_work(integer, interval)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. A poll may only use the identity its claim was issued for.
--
-- The claim carries the owner of the post and the identity the attempt froze.
-- The read that fetches the token enforces both, the platform and the active
-- flag in the SAME statement, so an account that was re-bound, disconnected or
-- handed to another owner between the claim and the read is never queried.
-- ---------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.claim_tiktok_publish_checks(integer, interval);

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
  attempt_started_at timestamptz,
  post_user_id       uuid,
  frozen_identity    text,
  event_checks       integer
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
    FROM due, public.posts p
   WHERE pp.id = due.id
     AND p.id = pp.post_id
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
     p.user_id,
     pp.response_data #>> '{tiktok_attempt,account_platform_user_id}',
     coalesce(
       CASE WHEN pp.response_data #>> '{tiktok_attempt,event_checks}' ~ '^[0-9]{1,9}$'
            THEN (pp.response_data #>> '{tiktok_attempt,event_checks}')::integer END,
       0);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_checks(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_checks(integer, interval)
  TO service_role;

DROP FUNCTION IF EXISTS public.claim_tiktok_publish_event_work(integer, interval);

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
  polling_stopped_at timestamptz,
  post_user_id       uuid,
  frozen_identity    text,
  event_checks       integer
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
                AND e.event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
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
              AND e.event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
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
            AND e.event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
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
    FROM due, public.posts p
   WHERE pp.id = due.id
     AND p.id = pp.post_id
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
     public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,polling_stopped_at}'),
     p.user_id,
     pp.response_data #>> '{tiktok_attempt,account_platform_user_id}',
     coalesce(
       CASE WHEN pp.response_data #>> '{tiktok_attempt,event_checks}' ~ '^[0-9]{1,9}$'
            THEN (pp.response_data #>> '{tiktok_attempt,event_checks}')::integer END,
       0);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_event_work(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_event_work(integer, interval)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. The sweep may not be monopolised by a refusing fan-out.
--
-- It delegates a post only when its fan-out work is DUE, so a post that keeps
-- refusing backs off on its own clock instead of occupying a slot of the
-- sweep's batch on every pass.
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
  v_due       boolean;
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
    -- this sweep's business: its unknown destinations may already have been
    -- published to. Its fan-out work is handed to the recovery when it is due,
    -- and when it is not due the post is simply left alone - it writes nothing
    -- here, and the rest of the batch is unaffected.
    SELECT pp.id,
           coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_next_check_at}'),
                    '-infinity'::timestamptz) <= now()
             AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,fanout_claimed_until}'),
                          '-infinity'::timestamptz) <= now()
      INTO v_tiktok, v_due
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
      IF v_due THEN
        PERFORM public.recover_tiktok_publish_fanout(v_post.id, v_tiktok);
      END IF;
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
  'with an open YouTube upload session is left alone. A destination of a post '
  'with a YouTube upload is closed with a non-retryable reason instead of a '
  'retry offer. A post whose durable TikTok fan-out work is DUE is handed to '
  'that recovery and is never swept; one that is not due is swept as before, '
  'so a refusing attempt cannot monopolise the batch.';

REVOKE ALL ON FUNCTION public.sweep_stale_processing_posts(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_stale_processing_posts(interval) TO service_role;

NOTIFY pgrst, 'reload schema';
