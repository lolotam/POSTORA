-- TikTok direct post: a durable publish attempt recorded BEFORE the first upload
-- byte, and the settlement of that attempt from authoritative evidence only.
--
-- WHY (incident, 2026-12-16): a native single-MP4 post uploaded fine, the status
-- endpoint answered PROCESSING_UPLOAD and then an `internal_error` envelope, the
-- worker threw and stored a `failed` row with no publish id, and TikTok's signed
-- `post.publish.complete` webhook arrived 601 ms later and matched nothing.
--
-- The fix has two halves. PR B (producer) records the attempt here before the
-- first PUT. PR A (this migration) is the settler: the recovery pass claims due
-- attempts, replays saved webhook events, reads the status endpoint through the
-- existing reader, and settles exactly one row.
--
-- Design decisions are binding and recorded in
-- docs/superpowers/plans/2026-12-16-tiktok-false-failure-durable-publish-id.md
-- §12 (Codex Astra debate round): parent-first locks; an attempt fence that does
-- not depend on any rollout switch; an idempotent replay that grants no second
-- dispatch; no revival of a cancelled or replaced parent; a shared status-query
-- budget per token; and a horizon that stops polling instead of inventing a
-- failure.
--
-- ADDITIVE ONLY. No existing table, function, policy or row is changed. Every
-- function is SECURITY DEFINER with a controlled search_path, revoked from
-- PUBLIC / anon / authenticated and granted to service_role only (ARCHITECTURE
-- §23): the service role bypasses RLS, so every ownership and attempt check
-- lives here, never in the caller.
--
-- Nothing calls these functions until the consumer deploys, so applying this
-- file changes no behaviour.

-- ---------------------------------------------------------------------------
-- 1. The shared status-query budget (D6).
--
-- 30 status queries per minute per token, counted across the worker AND the
-- recovery pass. The counter is durable so two isolates share it; the row lock
-- serialises the two writers.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tiktok_status_query_budget (
  social_account_id  uuid PRIMARY KEY REFERENCES public.social_accounts (id) ON DELETE CASCADE,
  window_started_at  timestamptz NOT NULL DEFAULT now(),
  used               integer NOT NULL DEFAULT 0 CHECK (used >= 0)
);

ALTER TABLE public.tiktok_status_query_budget ENABLE ROW LEVEL SECURITY;

-- No policy at all for the browser roles, and no grant either: the budget is
-- service-role state. RLS stays on so a future grant cannot widen by accident.
REVOKE ALL ON public.tiktok_status_query_budget FROM anon, authenticated;
GRANT ALL ON public.tiktok_status_query_budget TO service_role;

COMMENT ON TABLE public.tiktok_status_query_budget IS
  'Per-account TikTok status-query budget (D6): 30 per minute, shared by the '
  'publishing worker and the recovery pass. Service role only.';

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
  v_limit    integer := greatest(1, least(coalesce(p_limit, 30), 300));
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
-- 2. Record the attempt BEFORE the first upload byte (D1).
--
-- The fence is structural: the parent row is locked first, and under that lock
-- the account, the platform, the content and the processing attempt are all
-- validated. A worker whose claim was superseded cannot record, so it cannot
-- upload.
--
-- The row carries the publish id, the attempt identity and the state the
-- recovery pass needs. It carries NO token, NO upload URL and NO caption: the
-- content is stored as the md5 hash of the same content shape
-- close_post_fanout builds, so the row stays readable by its owner under RLS
-- without copying anything the owner may not see.
--
-- The `deferred` key is stripped: claim_deferred_publishes would otherwise
-- resume this row through process-post as a Meta container.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_tiktok_publish_attempt(
  p_post_id                        uuid,
  p_social_account_id              uuid,
  p_expected_processing_started_at timestamptz,
  p_publish_id                     text,
  p_response_data                  jsonb DEFAULT '{}'::jsonb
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

  IF v_account.user_id IS DISTINCT FROM v_post.user_id
     OR v_account.platform IS DISTINCT FROM 'tiktok' THEN
    RAISE EXCEPTION
      'record_tiktok_publish_attempt: account % is not a TikTok account of the owner of post % (pairing refused)',
      p_social_account_id, p_post_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- The attempt fence. It runs BEFORE the replay, so a superseded worker that
  -- replays its own publish id gets no row back and no authority to upload.
  IF v_post.status IS DISTINCT FROM 'processing'
     OR v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'attempt_changed');
  END IF;

  -- Lost acknowledgement: the same publish id already has its row.
  SELECT * INTO v_existing
    FROM public.platform_posts pp
   WHERE pp.post_id = p_post_id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
     AND pp.response_data ->> 'tiktok_publish_id' = p_publish_id
   ORDER BY pp.created_at
   LIMIT 1
     FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'recorded', false,
      'reason', 'replay',
      'platform_post_id', v_existing.id,
      'status', v_existing.status
    );
  END IF;

  -- A destination that already holds a publication is never uploaded again.
  SELECT * INTO v_existing
    FROM public.platform_posts pp
   WHERE pp.post_id = p_post_id
     AND pp.social_account_id = p_social_account_id
     AND pp.platform = 'tiktok'
     AND (
       pp.status IN ('pending', 'success')
       OR coalesce(pp.response_data ->> 'publish_outcome', '') IN ('uncertain', 'cancelled')
     )
   ORDER BY pp.created_at DESC
   LIMIT 1
     FOR UPDATE;

  IF FOUND THEN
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

  v_content := jsonb_build_object(
    'user_id', v_post.user_id,
    'caption', v_post.caption,
    'media_file_ids', v_post.media_file_ids,
    'metadata', public.normalize_threads_internal_metadata(v_post.metadata),
    'platforms', v_post.platforms,
    'scheduled_at', v_post.scheduled_at,
    'publish_requested_at', v_post.publish_requested_at,
    'source', v_post.source
  );

  v_attempt := jsonb_build_object(
    'version', 1,
    'attempt_started_at', p_expected_processing_started_at,
    'recorded_at', v_now,
    'content_hash', md5(v_content::text),
    'next_check_at', v_now + interval '3 minutes',
    'give_up_at', v_now + interval '24 hours',
    'claimed_until', NULL,
    'lease_token', NULL,
    'checks', 0,
    'last_check_at', NULL,
    'last_observation', NULL,
    'polling_stopped_at', NULL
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

REVOKE ALL ON FUNCTION public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_tiktok_publish_attempt(uuid, uuid, timestamptz, text, jsonb)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Claim the due attempts for the recovery pass (D6, D8).
--
-- Lease-guarded, bounded, and blind to every row that is not an attempt:
-- legacy pending TikTok rows (no tiktok_attempt) are never claimed, a row that
-- carries a `deferred` key is never claimed, a leased row is skipped, and a
-- row whose account no longer belongs to the post's owner is never claimed.
--
-- A token that already answered invalid is not polled again until the stored
-- account row changes (D6): the observation is kept with the time it was taken,
-- and a newer account row is the only thing that reopens the poll.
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
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,next_check_at}'),
                    '-infinity'::timestamptz) <= now()
       AND coalesce(public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,claimed_until}'),
                    '-infinity'::timestamptz) <= now()
       AND pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NULL
       AND a.user_id = p.user_id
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

-- ---------------------------------------------------------------------------
-- 4. Hand a claimed attempt back (D6, D8).
--
-- Compare-and-set on the row's own pending status and the lease token, so a
-- pass that lost its lease writes nothing. The next check is clamped to
-- between 30 seconds and one hour, so neither a broken caller nor a provider
-- stall can turn the pass into a tight loop or park a row for ever.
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
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND pp.response_data ? 'tiktok_attempt'
     AND pp.response_data #>> '{tiktok_attempt,lease_token}' = p_lease_token::text;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reschedule_tiktok_publish_check(uuid, uuid, timestamptz, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5. The horizon (D2c): stop polling, keep the row pending, never invent a
-- failure. Retry stays blocked because post_retry_block_reason answers
-- `publish_in_flight` for a pending row.
-- ---------------------------------------------------------------------------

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
   WHERE pp.id = p_platform_post_id
     AND pp.platform = 'tiktok'
     AND pp.status = 'pending'
     AND pp.response_data ? 'tiktok_attempt'
     AND pp.response_data #>> '{tiktok_attempt,lease_token}' = p_lease_token::text
     AND pp.response_data #>> '{tiktok_attempt,polling_stopped_at}' IS NULL;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.stop_tiktok_publish_polling(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stop_tiktok_publish_polling(uuid, uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Settle exactly one attempt from authoritative evidence (D3, D5, D7).
--
-- One transaction, parent lock first. The target is exact: one row, one
-- account, one publish id. An already-terminal row answers with the ACTUAL
-- stored winner; a later public id only enriches a stored success.
--
-- A row whose parent attempt is current goes through partner_settle_platform_post,
-- which keeps the roll-up, the partner event and the fan-out closure in one
-- place. A row whose parent was cancelled, replaced or edited settles ALONE:
-- the row records the truth, the parent is never revived and no notification
-- is readied.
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
  p_response_data     jsonb DEFAULT NULL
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
BEGIN
  IF p_platform_post_id IS NULL OR p_publish_id IS NULL OR p_social_account_id IS NULL THEN
    RAISE EXCEPTION 'settle_tiktok_publish_attempt: row, publish id and account are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'settle_tiktok_publish_attempt: % is not a terminal status', p_status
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

  IF NOT EXISTS (
    SELECT 1 FROM public.social_accounts a
     WHERE a.id = p_social_account_id
       AND a.user_id = v_post.user_id
  ) THEN
    RAISE EXCEPTION
      'settle_tiktok_publish_attempt: account % does not belong to the owner of post % (cross-tenant pairing refused)',
      p_social_account_id, v_post.id
      USING ERRCODE = 'foreign_key_violation';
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

  v_attempt := v_row.response_data -> 'tiktok_attempt';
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

  v_content := jsonb_build_object(
    'user_id', v_post.user_id,
    'caption', v_post.caption,
    'media_file_ids', v_post.media_file_ids,
    'metadata', public.normalize_threads_internal_metadata(v_post.metadata),
    'platforms', v_post.platforms,
    'scheduled_at', v_post.scheduled_at,
    'publish_requested_at', v_post.publish_requested_at,
    'source', v_post.source
  );

  v_parent_current := v_attempt_start IS NOT NULL
    AND v_post.processing_started_at IS NOT DISTINCT FROM v_attempt_start
    AND md5(v_content::text) IS NOT DISTINCT FROM (v_attempt ->> 'content_hash')
    AND v_post.status IN ('processing', 'completed', 'failed');

  v_response := v_response || jsonb_build_object(
    'tiktok_attempt', v_attempt || jsonb_build_object(
      'claimed_until', NULL,
      'lease_token', NULL,
      'settled_at', now(),
      'settled_status', p_status,
      'settled_parent_current', v_parent_current
    ));

  IF v_parent_current THEN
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

  -- The parent was cancelled, replaced or edited: settle the row alone.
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

  RETURN jsonb_build_object(
    'settled', true,
    'platform_post_id', v_row.id,
    'status', v_row.status,
    'parent_rolled_up', false,
    'post_status', v_post.status,
    'enqueued', v_enqueued
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_tiktok_publish_attempt(uuid, text, uuid, text, text, text, text, jsonb)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. The review orphan (D3): settle under the parent lock, and refuse when a
-- TikTok row for that post and account already exists. An orphan can never
-- create a second row, and a race between the orphan settle and an attempt
-- registration serialises on the parent lock.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.settle_tiktok_orphan_publish(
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
  v_post     public.posts%ROWTYPE;
  v_existing public.platform_posts%ROWTYPE;
BEGIN
  IF p_post_id IS NULL OR p_social_account_id IS NULL OR p_publish_id IS NULL THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: post, account and publish id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: % is not a terminal status', p_status
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT * INTO v_post FROM public.posts p WHERE p.id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settle_tiktok_orphan_publish: post % does not exist', p_post_id
      USING ERRCODE = 'foreign_key_violation';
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

REVOKE ALL ON FUNCTION public.settle_tiktok_orphan_publish(uuid, uuid, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_tiktok_orphan_publish(uuid, uuid, text, text, text, text, text)
  TO service_role;

NOTIFY pgrst, 'reload schema';
