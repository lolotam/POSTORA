-- TikTok attempt receipts: the claim has to be able to re-prove a post whose
-- TikTok result row is gone, and the receipt path has to keep retrying a close.
--
-- Migration 20261216160000 let a settled receipt close its parent after the
-- account (and so its result row) was deleted. Four defects survived it:
--
--   1. A fan-out the worker had ALREADY closed while the TikTok row was still
--      pending (closed, not ready) was refused for ever with
--      fanout_already_closed once the account was deleted.
--   2. A receipt that reached its terminal outcome inside the quiet window
--      (or while a sibling still blocked the close) was never retried: the
--      stale sweep only CONTINUEd past it. The same was true when the live
--      settlement won before the disconnect and the account was deleted after.
--   3. A sole TikTok destination whose row was deleted could not be claimed:
--      the claim's revalidation (close_post_fanout) refused an empty result
--      scope as results_not_ready.
--   4. With a sibling destination whose outcome is unknown, the claim's
--      revalidation counted live rows only, found no success, and REVERSED a
--      completed parent to failed while still returning claimed = true.
--
-- The repair is structural. close_post_fanout learns exactly one new kind of
-- evidence - a terminal receipt of the CURRENT attempt that has no live result
-- row - and only when exactly one target of the frozen scope is missing a row,
-- that target is an account that is gone (or is back under the receipt's
-- fingerprint), and exactly one such receipt exists. Everything else keeps the
-- old, strict behaviour, so legacy and non-TikTok posts see no difference.
--
-- The receipt table is not widened: no column, no copy of a publish id or a
-- fingerprint into posts.metadata, no extra retention. The evidence is read
-- from the receipt at the moment it is needed.
--
-- This file also makes the event claim fair. It used to return the first N
-- publish ids by name for ever, so events that can never be applied (another
-- identity, a contradicted outcome, an ambiguous receipt) starved every valid
-- confirmation behind them. The claim now skips evidence that cannot apply
-- and rotates its window so a refusing publish id is revisited, not repeated.

-- ---------------------------------------------------------------------------
-- 1. The clock the rotation reads. A function, so a test can pin it exactly as
--    it pins tiktok_publish_attempt_quiet_after().
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_receipt_rotation_bucket()
RETURNS bigint
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (extract(epoch FROM now())::bigint / 60);
$$;

COMMENT ON FUNCTION public.tiktok_receipt_rotation_bucket() IS
  'The minute bucket the receipt sweeps and the saved-event claim rotate on. '
  'A function so a test can pin the window.';

REVOKE ALL ON FUNCTION public.tiktok_receipt_rotation_bucket() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_receipt_rotation_bucket() TO service_role;

-- ---------------------------------------------------------------------------
-- 2. The evidence: terminal receipts of the current attempt with no live row.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_receipt_evidence(
  p_post_id uuid,
  p_attempt timestamptz
)
RETURNS TABLE (publish_id text, outcome text, account_fingerprint text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT r.publish_id, r.outcome, r.account_fingerprint
    FROM public.tiktok_publish_attempt_receipts r
   WHERE r.post_id = p_post_id
     AND p_attempt IS NOT NULL
     AND r.attempt_started_at IS NOT DISTINCT FROM p_attempt
     AND r.outcome <> 'pending'
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_posts pp
        WHERE pp.post_id = r.post_id
          AND pp.platform = 'tiktok'
          AND pp.response_data ->> 'tiktok_publish_id' = r.publish_id
     )
   ORDER BY r.publish_id;
$$;

COMMENT ON FUNCTION public.tiktok_receipt_evidence(uuid, timestamptz) IS
  'The terminal receipts of one attempt whose result row is gone. A receipt '
  'that still has a live row is not evidence here: the row answers for it.';

REVOKE ALL ON FUNCTION public.tiktok_receipt_evidence(uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_receipt_evidence(uuid, timestamptz) TO service_role;

-- The ONE receipt that can answer for the ONE destination of a frozen scope
-- that has no result row, or NULL when the scope does not fit that shape.
-- Two candidates, a missing destination nobody can explain, or none at all is
-- NULL: guessing would write an outcome for a destination nobody verified.
CREATE OR REPLACE FUNCTION public.tiktok_detached_receipt(
  p_post_id    uuid,
  p_attempt    timestamptz,
  p_target_ids uuid[],
  p_exact_ids  uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user     uuid;
  v_count    integer;
  v_receipt  record;
  v_missing  uuid[];
  v_account  uuid;
BEGIN
  IF p_post_id IS NULL OR p_attempt IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT count(*) INTO v_count FROM public.tiktok_receipt_evidence(p_post_id, p_attempt);
  IF v_count <> 1 THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_receipt FROM public.tiktok_receipt_evidence(p_post_id, p_attempt) LIMIT 1;

  SELECT coalesce(array_agg(t.id), ARRAY[]::uuid[]) INTO v_missing
    FROM (SELECT DISTINCT x AS id FROM unnest(coalesce(p_target_ids, ARRAY[]::uuid[])) x) t
   WHERE NOT EXISTS (
     SELECT 1 FROM public.platform_posts pp
      WHERE pp.id = ANY(coalesce(p_exact_ids, ARRAY[]::uuid[]))
        AND pp.post_id = p_post_id
        AND pp.social_account_id = t.id
   );
  IF cardinality(v_missing) <> 1 THEN
    RETURN NULL;
  END IF;
  v_account := v_missing[1];

  SELECT p.user_id INTO v_user FROM public.posts p WHERE p.id = p_post_id;

  -- The missing destination is explained only when its account is gone, or is
  -- the post owner's own account under the identity the receipt was taken for.
  -- A scope comes from posts.metadata, which the browser can write, so an
  -- account id that exists but belongs to somebody else is never "gone".
  IF EXISTS (SELECT 1 FROM public.social_accounts sa WHERE sa.id = v_account)
     AND NOT EXISTS (
       SELECT 1 FROM public.social_accounts sa
        WHERE sa.id = v_account
          AND sa.user_id = v_user
          AND public.tiktok_attempt_account_fingerprint(sa.platform_user_id, p_post_id) = v_receipt.account_fingerprint
     ) THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'publish_id', v_receipt.publish_id,
    'outcome', v_receipt.outcome,
    'account_id', v_account
  );
END;
$$;

COMMENT ON FUNCTION public.tiktok_detached_receipt(uuid, timestamptz, uuid[], uuid[]) IS
  'The single terminal receipt that answers for the single destination of a '
  'frozen scope with no result row, or NULL. Read-only; no retention.';

REVOKE ALL ON FUNCTION public.tiktok_detached_receipt(uuid, timestamptz, uuid[], uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_detached_receipt(uuid, timestamptz, uuid[], uuid[]) TO service_role;

-- The result summary a notification can state for that destination: platform
-- and status only. It carries no URL and invents none.
CREATE OR REPLACE FUNCTION public.tiktok_detached_results(p_post_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post      public.posts%ROWTYPE;
  v_candidate jsonb;
  v_detached  jsonb;
  v_targets   uuid[];
  v_exact     uuid[];
BEGIN
  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id;
  IF NOT FOUND THEN
    RETURN '[]'::jsonb;
  END IF;

  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_targets
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;
  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_exact
    FROM jsonb_array_elements_text(v_candidate -> 'exact_platform_post_ids') x;

  v_detached := public.tiktok_detached_receipt(
    v_post.id,
    public.youtube_upload_safe_timestamptz(v_candidate ->> 'attempt_started_at'),
    v_targets,
    v_exact
  );
  IF v_detached IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  RETURN jsonb_build_array(jsonb_build_object(
    'platform', 'tiktok',
    'status', CASE WHEN v_detached ->> 'outcome' = 'success' THEN 'success' ELSE 'failed' END
  ));
END;
$$;

COMMENT ON FUNCTION public.tiktok_detached_results(uuid) IS
  'The notification summary of a TikTok destination whose result row is gone: '
  'platform and status from its terminal receipt, never a URL. [] when the '
  'post has no such destination.';

REVOKE ALL ON FUNCTION public.tiktok_detached_results(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_detached_results(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. close_post_fanout: the readiness decision that counts the receipt.
--
-- Identical to migration 20261119120000 except at the marked places. With no
-- detached receipt every check behaves as before.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.close_post_fanout(
  p_post_id uuid,
  p_expected_processing_started_at timestamp with time zone,
  p_expected_content jsonb,
  p_exact_platform_post_ids uuid[],
  p_retained_platform_post_ids uuid[]
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_post public.posts%ROWTYPE;
  v_content jsonb;
  v_candidate jsonb;
  v_exact_count integer;
  v_pending_count integer;
  v_success_count integer;
  v_retained_count integer;
  v_status text;
  v_all_rows uuid[];
  v_expected_retained uuid[];
  v_target_ids uuid[];
  v_anchor_ids uuid[];
  v_frozen_ids uuid[];
  v_carried_ids uuid[];
  v_result_statuses jsonb;
  v_managed_image boolean;
  v_detached jsonb;
  v_detached_account uuid;
  v_vanished uuid[];
BEGIN
  IF p_post_id IS NULL OR p_expected_processing_started_at IS NULL THEN
    RETURN jsonb_build_object('closed', false, 'error', 'invalid_arguments');
  END IF;

  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('closed', false, 'error', 'post_not_found');
  END IF;

  IF v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('closed', false, 'error', 'attempt_mismatch');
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

  IF v_content IS DISTINCT FROM jsonb_set(
    p_expected_content,
    '{metadata}',
    public.normalize_threads_internal_metadata(p_expected_content -> 'metadata'),
    true
  ) THEN
    RETURN jsonb_build_object('closed', false, 'error', 'content_mismatch');
  END IF;

  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NULL
     OR public.youtube_upload_safe_timestamptz(v_candidate ->> 'attempt_started_at') IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('closed', false, 'error', 'no_candidate_for_attempt');
  END IF;

  IF v_candidate ->> 'content_hash' IS DISTINCT FROM md5(v_content::text)
     OR coalesce((v_candidate ->> 'consumed')::boolean, false)
     OR NOT coalesce(v_post.status = 'processing' OR (
       v_post.status IN ('completed', 'failed')
       AND v_post.metadata ->> 'settlement_rollup_status' = v_post.status
       AND (v_post.metadata ->> 'settlement_rollup_processing_started_at')::timestamptz = p_expected_processing_started_at
     ), false) THEN
    RETURN jsonb_build_object('closed', false, 'error', 'candidate_authority_changed');
  END IF;
  IF v_post.metadata ? 'final_notification_intent' THEN
    RETURN jsonb_build_object('closed', false, 'error', 'managed_image_owner');
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.platform_posts pp WHERE pp.post_id = p_post_id
      AND pp.response_data #>> '{deferred,kind}' = 'threads'
      AND pp.response_data #>> '{deferred,media_type}' = 'IMAGE'
      AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{deferred,attempt_started_at}') = p_expected_processing_started_at
  ) INTO v_managed_image;
  SELECT coalesce(array_agg(x::uuid ORDER BY x), ARRAY[]::uuid[]) INTO v_expected_retained
    FROM jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids') x;
  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_target_ids
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;

  -- CHANGED: the one destination of the frozen scope that only a receipt can
  -- answer for. NULL for every post that has none, which keeps the strict
  -- checks below exactly as they were.
  IF p_exact_platform_post_ids IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM unnest(p_exact_platform_post_ids) x WHERE x IS NULL) THEN
    v_detached := public.tiktok_detached_receipt(
      p_post_id, p_expected_processing_started_at, v_target_ids, p_exact_platform_post_ids
    );
  END IF;
  v_detached_account := (v_detached ->> 'account_id')::uuid;

  IF cardinality(v_target_ids) = 0 OR cardinality(p_exact_platform_post_ids) IS NULL
     OR (cardinality(p_exact_platform_post_ids) = 0 AND v_detached IS NULL)
     OR EXISTS (SELECT 1 FROM unnest(p_exact_platform_post_ids) x WHERE x IS NULL)
     OR cardinality(p_exact_platform_post_ids) <> (SELECT count(DISTINCT x) FROM unnest(p_exact_platform_post_ids) x)
     OR v_expected_retained IS DISTINCT FROM (
       SELECT coalesce(array_agg(x ORDER BY x::text), ARRAY[]::uuid[]) FROM unnest(coalesce(p_retained_platform_post_ids, ARRAY[]::uuid[])) x
     ) THEN
    RETURN jsonb_build_object('closed', false, 'error', 'result_scope_mismatch');
  END IF;
  -- Resolve the original worker's explicit carried-Story receipts on closure and
  -- every refresh, including a recorder's committed-but-unacknowledged insert.
  -- Existing-row recorder replays need not settle again to authorize this result.
  SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_frozen_ids
    FROM jsonb_array_elements_text(v_candidate -> 'exact_platform_post_ids') x;
  IF v_candidate ->> 'fanout_closed' = 'true' THEN
    SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_anchor_ids
      FROM jsonb_array_elements_text(v_candidate -> 'original_platform_post_ids') x;
    -- CHANGED: a scope whose only destination is the detached receipt has no
    -- original rows to anchor on.
    IF cardinality(v_anchor_ids) = 0 AND v_detached IS NULL THEN
      RETURN jsonb_build_object('closed', false, 'error', 'original_scope_unavailable');
    END IF;
  ELSE
    v_anchor_ids := p_exact_platform_post_ids;
    v_frozen_ids := p_exact_platform_post_ids;
  END IF;
  -- Derived successes are results only; they never become original carrier authority.
  v_candidate := v_candidate || jsonb_build_object('original_platform_post_ids', to_jsonb(v_anchor_ids));
  PERFORM anchor.id FROM public.platform_posts anchor WHERE anchor.id = ANY(v_anchor_ids)
    ORDER BY anchor.id FOR UPDATE;
  SELECT coalesce(array_agg(DISTINCT story.id), ARRAY[]::uuid[]) INTO v_carried_ids
    FROM public.platform_posts anchor
    JOIN public.platform_posts story ON story.post_id = anchor.post_id
      AND story.social_account_id = anchor.social_account_id
      AND story.platform_post_id = anchor.response_data #>> '{unrecorded_story,id}'
    JOIN public.social_accounts account ON account.id = story.social_account_id
   WHERE anchor.id = ANY(v_anchor_ids) AND anchor.post_id = p_post_id
     AND anchor.platform = 'instagram' AND story.platform = 'instagram'
     AND coalesce(anchor.response_data ->> 'ig_post_subtype', '') <> 'story'
     AND story.status = 'success' AND story.response_data ->> 'ig_post_subtype' = 'story'
     AND account.user_id = v_post.user_id AND account.id = ANY(v_target_ids)
     AND NOT (story.id = ANY(v_expected_retained));
  SELECT coalesce(array_agg(DISTINCT id ORDER BY id), ARRAY[]::uuid[]) INTO p_exact_platform_post_ids
    FROM unnest(p_exact_platform_post_ids || v_carried_ids) id;
  IF v_candidate ->> 'fanout_closed' = 'true' AND NOT (
    p_exact_platform_post_ids @> (v_frozen_ids || v_carried_ids)
    AND (v_frozen_ids || v_carried_ids) @> p_exact_platform_post_ids
  ) THEN
    RETURN jsonb_build_object('closed', false, 'error', 'fanout_scope_frozen');
  END IF;
  -- CHANGED: a frozen exact row that vanished with its account (the
  -- cascade on social_accounts) is explained by the detached receipt, and only
  -- by it: at most one such row, only when a receipt answers for the missing
  -- destination. It is dropped from the working set so the live rows are still
  -- validated strictly; the frozen scope is rewritten without it only while
  -- the candidate is unconsumed (a consumed claim is refused above).
  IF v_detached IS NOT NULL THEN
    SELECT coalesce(array_agg(x), ARRAY[]::uuid[]) INTO v_vanished
      FROM unnest(p_exact_platform_post_ids) x
     WHERE NOT EXISTS (SELECT 1 FROM public.platform_posts pp WHERE pp.id = x);
    IF cardinality(v_vanished) > 1 THEN
      RETURN jsonb_build_object('closed', false, 'error', 'invalid_result_scope');
    END IF;
    IF cardinality(v_vanished) = 1 THEN
      SELECT coalesce(array_agg(x), ARRAY[]::uuid[]) INTO p_exact_platform_post_ids
        FROM unnest(p_exact_platform_post_ids) x WHERE x <> ALL (v_vanished);
    END IF;
  END IF;
  -- Parent lock precedes result locks in both settlement and closure.
  PERFORM pp.id FROM public.platform_posts pp
    WHERE pp.id = ANY(p_exact_platform_post_ids || v_expected_retained)
    ORDER BY pp.id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM unnest(p_exact_platform_post_ids) rid
    WHERE NOT EXISTS (
      SELECT 1 FROM public.platform_posts pp JOIN public.social_accounts sa ON sa.id = pp.social_account_id
       WHERE pp.id = rid AND pp.post_id = p_post_id AND sa.user_id = v_post.user_id
         AND pp.social_account_id = ANY(v_target_ids) AND pp.platform = sa.platform
         AND pp.status IN ('pending', 'success', 'failed')
         AND (pp.created_at >= p_expected_processing_started_at
           OR public.youtube_upload_safe_timestamptz(pp.response_data #>> '{deferred,attempt_started_at}') = p_expected_processing_started_at)
    )
  ) OR EXISTS (
    -- CHANGED: the detached destination is the one target allowed to have no
    -- exact row; every other target still needs one.
    SELECT 1 FROM unnest(v_target_ids) tid
     WHERE tid IS DISTINCT FROM v_detached_account
       AND NOT EXISTS (
         SELECT 1 FROM public.platform_posts pp WHERE pp.id = ANY(p_exact_platform_post_ids) AND pp.social_account_id = tid
       )
  ) OR EXISTS (
    SELECT 1 FROM unnest(v_expected_retained) rid WHERE NOT EXISTS (
      SELECT 1 FROM public.platform_posts pp JOIN public.social_accounts sa ON sa.id = pp.social_account_id
       WHERE pp.id = rid AND pp.post_id = p_post_id AND pp.status = 'success' AND sa.user_id = v_post.user_id
    )
  ) THEN
    RETURN jsonb_build_object('closed', false, 'error', 'invalid_result_scope');
  END IF;

  -- Check all exact rows exist for post
  IF p_exact_platform_post_ids IS NOT NULL AND cardinality(p_exact_platform_post_ids) > 0 THEN
    SELECT count(*) INTO v_exact_count
      FROM public.platform_posts pp
     WHERE pp.id = ANY(p_exact_platform_post_ids)
       AND pp.post_id = p_post_id;
    IF v_exact_count <> cardinality(p_exact_platform_post_ids) THEN
      RETURN jsonb_build_object('closed', false, 'error', 'exact_rows_mismatch');
    END IF;
  ELSE
    p_exact_platform_post_ids := ARRAY[]::uuid[];
  END IF;

  IF p_retained_platform_post_ids IS NULL THEN
    p_retained_platform_post_ids := ARRAY[]::uuid[];
  END IF;

  -- Check pending status on exact rows
  SELECT count(*) FILTER (WHERE pp.status = 'pending'),
         count(*) FILTER (WHERE pp.status = 'success')
    INTO v_pending_count, v_success_count
    FROM public.platform_posts pp
   WHERE pp.id = ANY(p_exact_platform_post_ids);

  -- Count retained successes
  SELECT count(*) INTO v_retained_count
    FROM public.platform_posts pp
   WHERE pp.id = ANY(p_retained_platform_post_ids) AND pp.status = 'success';

  v_all_rows := array_cat(p_exact_platform_post_ids, p_retained_platform_post_ids);

  IF v_managed_image OR v_pending_count > 0 THEN
    -- Not ready yet (native pending or deferred)
    v_candidate := v_candidate || jsonb_build_object(
      'fanout_closed', true,
      'ready', false,
      'exact_platform_post_ids', to_jsonb(p_exact_platform_post_ids),
      'retained_platform_post_ids', to_jsonb(p_retained_platform_post_ids)
    );
    UPDATE public.posts
       SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
     WHERE id = p_post_id;

    RETURN jsonb_build_object(
      'closed', true,
      'ready', false,
      'status', v_post.status,
      'pending_rows', v_pending_count
    );
  ELSE
    -- All exact rows are terminal!
    -- CHANGED: the detached receipt counts for its own destination, exactly as
    -- close_tiktok_attempt_receipt_parent counted it when it closed the post.
    v_status := CASE
      WHEN (v_success_count + v_retained_count
            + CASE WHEN v_detached ->> 'outcome' = 'success' THEN 1 ELSE 0 END) > 0
        THEN 'completed'
      ELSE 'failed'
    END;
    SELECT coalesce(jsonb_object_agg(pp.id::text, pp.status), '{}'::jsonb) INTO v_result_statuses
      FROM public.platform_posts pp WHERE pp.id = ANY(v_all_rows);
    -- Bind a claim to the prepared result snapshot, not merely the parent attempt.
    IF v_candidate -> 'authorized_platform_post_statuses' IS DISTINCT FROM v_result_statuses
       OR v_candidate ->> 'status' IS DISTINCT FROM v_status THEN
      v_candidate := v_candidate || jsonb_build_object('candidate_id', gen_random_uuid());
    END IF;

    -- Atomically update status and ready candidate
    IF v_post.status = 'processing' OR v_post.status IS DISTINCT FROM v_status THEN
      UPDATE public.posts
         SET status = v_status,
             metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
               'settlement_rollup_at', now(), 'settlement_rollup_status', v_status,
               'settlement_rollup_processing_started_at', p_expected_processing_started_at),
             posted_at = CASE WHEN v_status = 'completed' THEN coalesce(posted_at, now()) ELSE posted_at END
       WHERE id = p_post_id;
    END IF;

    v_candidate := v_candidate || jsonb_build_object(
      'fanout_closed', true,
      'ready', true,
      'status', v_status,
      'exact_platform_post_ids', to_jsonb(p_exact_platform_post_ids),
      'retained_platform_post_ids', to_jsonb(p_retained_platform_post_ids),
      'authorized_platform_post_ids', to_jsonb(v_all_rows),
      'authorized_platform_post_statuses', v_result_statuses
    );

    UPDATE public.posts
       SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
     WHERE id = p_post_id;

    RETURN jsonb_build_object(
      'closed', true,
      'ready', true,
      'status', v_status,
      'authorized_platform_post_ids', to_jsonb(v_all_rows)
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.close_post_fanout(uuid, timestamptz, jsonb, uuid[], uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_post_fanout(uuid, timestamptz, jsonb, uuid[], uuid[])
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. The claim: the same locked checks, plus the detached summary.
--
-- Only the returned object changes. detached_results is read under the parent
-- lock the claim already holds, so it describes the exact state the claim
-- consumed.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_legacy_notification_snapshot(
  p_post_id uuid,
  p_expected_processing_started_at timestamp with time zone,
  p_expected_content jsonb,
  p_expected_snapshot jsonb,
  p_candidate_id uuid DEFAULT NULL::uuid,
  p_lease interval DEFAULT '00:03:00'::interval,
  p_claim_id uuid DEFAULT NULL::uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_post public.posts%ROWTYPE;
  v_content jsonb;
  v_candidate jsonb;
  v_claim_id uuid := gen_random_uuid();
  v_readiness jsonb;
  v_snapshot jsonb;
BEGIN
  IF p_post_id IS NULL OR p_expected_processing_started_at IS NULL THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'invalid_arguments');
  END IF;

  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'post_missing');
  END IF;

  IF v_post.processing_started_at IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'attempt_mismatch', 'current_status', v_post.status);
  END IF;

  IF v_post.status NOT IN ('completed', 'failed') THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'status_not_terminal', 'current_status', v_post.status);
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

  IF v_content IS DISTINCT FROM jsonb_set(
    p_expected_content,
    '{metadata}',
    public.normalize_threads_internal_metadata(p_expected_content -> 'metadata'),
    true
  ) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'content_mismatch');
  END IF;

  -- Marker check: already notified?
  IF (v_post.metadata ->> 'final_notified_at') IS NOT NULL
     AND (v_post.metadata ->> 'final_notified_at')::timestamptz >= p_expected_processing_started_at THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'already_notified');
  END IF;

  -- Managed intent check: managed intent takes precedence
  IF v_post.metadata ? 'final_notification_intent'
     AND (v_post.metadata #>> '{final_notification_intent,attempt_started_at}')::timestamptz IS NOT DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'managed_intent');
  END IF;

  -- Check candidate
  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NULL THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'no_candidate');
  END IF;

  IF (v_candidate ->> 'attempt_started_at')::timestamptz IS DISTINCT FROM p_expected_processing_started_at THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_attempt_mismatch');
  END IF;

  IF v_candidate ->> 'content_hash' IS DISTINCT FROM md5(v_content::text)
     OR v_candidate ->> 'status' IS DISTINCT FROM v_post.status
     OR v_candidate ->> 'fanout_closed' IS DISTINCT FROM 'true'
     OR EXISTS (
       SELECT 1 FROM public.platform_posts pp WHERE pp.post_id = p_post_id
         AND pp.response_data #>> '{deferred,kind}' = 'threads'
         AND pp.response_data #>> '{deferred,media_type}' = 'IMAGE'
         AND (pp.response_data #>> '{deferred,attempt_started_at}')::timestamptz = p_expected_processing_started_at
     ) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_authority_changed');
  END IF;

  IF p_candidate_id IS NOT NULL
     AND (v_candidate ->> 'candidate_id')::uuid IS DISTINCT FROM p_candidate_id THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_id_mismatch');
  END IF;

  IF (v_candidate ->> 'ready') IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_not_ready');
  END IF;

  IF coalesce((v_candidate ->> 'consumed')::boolean, false) = true THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_already_consumed');
  END IF;

  -- Revalidate the frozen rows under the same parent/result locks before consumption.
  v_readiness := public.close_post_fanout(
    p_post_id, p_expected_processing_started_at, p_expected_content,
    ARRAY(SELECT jsonb_array_elements_text(v_candidate -> 'exact_platform_post_ids')::uuid),
    ARRAY(SELECT jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids')::uuid)
  );
  IF v_readiness ->> 'ready' IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'results_not_ready');
  END IF;
  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id;
  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF p_candidate_id IS NOT NULL
     AND (v_candidate ->> 'candidate_id')::uuid IS DISTINCT FROM p_candidate_id THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'candidate_refreshed');
  END IF;

  -- Lease check: if held by someone else, refuse
  IF coalesce((v_candidate ->> 'claimed_until')::timestamptz, '-infinity') > now()
     AND (p_claim_id IS NULL OR (v_candidate ->> 'claim_id')::uuid IS DISTINCT FROM p_claim_id) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'lease_held');
  END IF;
  IF p_claim_id IS NOT NULL AND (
    (v_candidate ->> 'claim_id')::uuid IS DISTINCT FROM p_claim_id
    OR coalesce((v_candidate ->> 'claimed_until')::timestamptz, '-infinity') <= now()
  ) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'stale_scheduling_claim');
  END IF;

  -- Compare the consumer's pre-read under the parent and result locks.
  -- A stale reader keeps the right to retry. Return exactly what was checked.
  v_snapshot := jsonb_build_object(
    'status', v_post.status,
    'authorized_platform_post_ids', v_candidate -> 'authorized_platform_post_ids',
    'detached_results', public.tiktok_detached_results(p_post_id)
  );
  IF p_expected_snapshot IS NOT NULL AND p_expected_snapshot IS DISTINCT FROM v_snapshot THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'snapshot_changed');
  END IF;

  -- ATOMICALLY claim and consume: stamp final_notified_at and mark candidate consumed
  UPDATE public.posts
     SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
           'final_notified_at', now(),
           'legacy_notification_candidate', v_candidate || jsonb_build_object(
             'consumed', true,
             'consumed_at', now(),
             'claimed_until', now() + p_lease,
             'claim_id', v_claim_id
           )
         )
   WHERE id = p_post_id;

  RETURN v_snapshot || jsonb_build_object('claimed', true, 'claim_id', v_claim_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_legacy_notification_snapshot(uuid, timestamptz, jsonb, jsonb, uuid, interval, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_legacy_notification_snapshot(uuid, timestamptz, jsonb, jsonb, uuid, interval, uuid)
  TO service_role;

-- Preserve the existing service-only signature during the migration-first rollout.
CREATE OR REPLACE FUNCTION public.claim_legacy_notification_candidate(
  p_post_id uuid,
  p_expected_processing_started_at timestamp with time zone,
  p_expected_content jsonb,
  p_candidate_id uuid DEFAULT NULL::uuid,
  p_lease interval DEFAULT '00:03:00'::interval,
  p_claim_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.claim_legacy_notification_snapshot(
    p_post_id, p_expected_processing_started_at, p_expected_content,
    NULL::jsonb, p_candidate_id, p_lease, p_claim_id
  );
$$;

REVOKE ALL ON FUNCTION public.claim_legacy_notification_candidate(uuid, timestamptz, jsonb, uuid, interval, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_legacy_notification_candidate(uuid, timestamptz, jsonb, uuid, interval, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4b. Refreshing a ready candidate whose frozen row vanished.
--
-- A destination can lose its result row AFTER the fan-out was closed ready
-- (the account was disconnected). The unconsumed candidate still lists that
-- row, so a consumer that reads the listed rows before it claims cannot read
-- it. This runs the SAME revalidation the claim runs, under the same parent
-- lock, and nothing else: it never consumes the candidate, never stamps the
-- send-once marker and never writes a status the revalidation would not.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.refresh_legacy_notification_candidate(
  p_post_id uuid,
  p_expected_processing_started_at timestamptz,
  p_expected_content jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_before    jsonb;
  v_after     jsonb;
  v_readiness jsonb;
BEGIN
  IF p_post_id IS NULL OR p_expected_processing_started_at IS NULL THEN
    RETURN jsonb_build_object('refreshed', false, 'reason', 'invalid_arguments');
  END IF;

  SELECT metadata -> 'legacy_notification_candidate' INTO v_before FROM public.posts WHERE id = p_post_id;
  IF v_before IS NULL
     OR coalesce((v_before ->> 'consumed')::boolean, false)
     OR (v_before ->> 'ready') IS DISTINCT FROM 'true'
     OR (v_before ->> 'fanout_closed') IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('refreshed', false, 'reason', 'nothing_to_refresh');
  END IF;

  v_readiness := public.close_post_fanout(
    p_post_id, p_expected_processing_started_at, p_expected_content,
    ARRAY(SELECT jsonb_array_elements_text(v_before -> 'exact_platform_post_ids')::uuid),
    ARRAY(SELECT jsonb_array_elements_text(v_before -> 'retained_platform_post_ids')::uuid)
  );

  SELECT metadata -> 'legacy_notification_candidate' INTO v_after FROM public.posts WHERE id = p_post_id;
  RETURN jsonb_build_object(
    'refreshed', v_after ->> 'candidate_id' IS DISTINCT FROM v_before ->> 'candidate_id',
    'ready', coalesce(v_readiness ->> 'ready', 'false') = 'true'
  );
END;
$$;

COMMENT ON FUNCTION public.refresh_legacy_notification_candidate(uuid, timestamptz, jsonb) IS
  'Runs the claim''s own revalidation on an unconsumed ready candidate so a row '
  'that vanished with its account is dropped from the scope before a consumer '
  'reads it. Never consumes, never stamps the send-once marker.';

REVOKE ALL ON FUNCTION public.refresh_legacy_notification_candidate(uuid, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_legacy_notification_candidate(uuid, timestamptz, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. close_tiktok_attempt_receipt_parent.
--
-- Two changes:
--   * a candidate the worker already closed while a row was still pending
--     (fanout_closed, not ready, not consumed) is closed from the receipt too,
--     as long as nothing widens the frozen scope;
--   * the removed account is no longer pruned from target_account_ids. The
--     scope stays what it was frozen as, and close_post_fanout explains the one
--     missing destination from the receipt instead of from a rewritten scope.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.close_tiktok_attempt_receipt_parent(
  p_post_id uuid,
  p_publish_id text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_post            public.posts%ROWTYPE;
  v_receipt         public.tiktok_publish_attempt_receipts%ROWTYPE;
  v_candidate       jsonb;
  v_attempt         timestamptz;
  v_content         jsonb;
  v_targets         uuid[];
  v_retained        uuid[];
  v_rows            uuid[];
  v_frozen          uuid[];
  v_waiting         boolean := false;
  v_unknown         uuid[] := ARRAY[]::uuid[];
  v_removed         uuid[] := ARRAY[]::uuid[];
  v_blocked         uuid[] := ARRAY[]::uuid[];
  v_active          uuid[] := ARRAY[]::uuid[];
  v_writable        uuid[] := ARRAY[]::uuid[];
  v_receipt_targets uuid[] := ARRAY[]::uuid[];
  v_platform        text;
  v_new_row         uuid;
  v_success         integer := 0;
  v_retained_ok     integer := 0;
  v_status          text;
  v_all_rows        uuid[];
  v_statuses        jsonb;
  r_target          record;
BEGIN
  IF p_post_id IS NULL OR p_publish_id IS NULL THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'invalid_arguments', 'retryable', false);
  END IF;

  -- Parent lock first, as everywhere else in this feature.
  SELECT * INTO v_post FROM public.posts WHERE id = p_post_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'post_not_found', 'retryable', false);
  END IF;

  IF v_post.status IS DISTINCT FROM 'processing' THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'parent_not_processing', 'retryable', false);
  END IF;

  SELECT * INTO v_receipt
    FROM public.tiktok_publish_attempt_receipts r
   WHERE r.post_id = p_post_id AND r.publish_id = p_publish_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'receipt_not_found', 'retryable', false);
  END IF;

  IF v_receipt.outcome = 'pending' THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'receipt_not_terminal', 'retryable', true);
  END IF;

  -- A NEWER attempt owns the parent; an older receipt never closes it.
  IF v_receipt.attempt_started_at IS DISTINCT FROM v_post.processing_started_at THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'receipt_not_current_attempt', 'retryable', false);
  END IF;

  v_candidate := v_post.metadata -> 'legacy_notification_candidate';
  IF v_candidate IS NULL THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'no_candidate', 'retryable', false);
  END IF;

  v_attempt := public.youtube_upload_safe_timestamptz(v_candidate ->> 'attempt_started_at');
  IF v_attempt IS NULL OR v_post.processing_started_at IS DISTINCT FROM v_attempt THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'stale_attempt', 'retryable', false);
  END IF;

  -- THE DIGEST. Evidence of the old content never closes an edited post.
  v_content := public.tiktok_publish_canonical_content(v_post);
  IF (v_candidate ->> 'content_hash') IS DISTINCT FROM md5(v_content::text) THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'content_changed', 'retryable', false);
  END IF;

  -- A consumed candidate is never rewritten.
  IF coalesce((v_candidate ->> 'consumed')::boolean, false) THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'candidate_already_consumed', 'retryable', false);
  END IF;

  -- CHANGED: a fan-out the worker closed while a row was still pending is
  -- waiting, not finished. It is closed from the receipt like an open one; a
  -- fan-out that is already READY has nothing left to close.
  IF (v_candidate ->> 'fanout_closed') = 'true' THEN
    IF (v_candidate ->> 'ready') = 'true' THEN
      RETURN jsonb_build_object('closed', false, 'reason', 'fanout_already_closed', 'retryable', false);
    END IF;
    v_waiting := true;
  END IF;

  IF v_post.processing_started_at IS NOT NULL
     AND now() < v_post.processing_started_at + public.tiktok_publish_attempt_quiet_after() THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'attempt_may_still_be_running', 'retryable', true);
  END IF;

  SELECT coalesce(array_agg(DISTINCT x::uuid), ARRAY[]::uuid[]) INTO v_targets
    FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x;
  SELECT coalesce(array_agg(x::uuid ORDER BY x::text), ARRAY[]::uuid[]) INTO v_retained
    FROM jsonb_array_elements_text(v_candidate -> 'retained_platform_post_ids') x;
  IF cardinality(v_targets) = 0 THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'no_target_scope', 'retryable', false);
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

  -- CHANGED: a closed-but-waiting scope is never widened. Every row this
  -- attempt owns must already be inside the scope the worker froze; a row the
  -- worker never saw is a different story that nobody has verified.
  IF v_waiting THEN
    SELECT coalesce(array_agg(x::uuid), ARRAY[]::uuid[]) INTO v_frozen
      FROM jsonb_array_elements_text(v_candidate -> 'exact_platform_post_ids') x;
    IF EXISTS (SELECT 1 FROM unnest(v_rows) x WHERE NOT (x = ANY(v_frozen))) THEN
      RETURN jsonb_build_object('closed', false, 'reason', 'fanout_scope_widened', 'retryable', false);
    END IF;
  END IF;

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
    -- own recovery, whatever state that session is in.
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
      -- The account is gone or belongs to somebody else: the receipt is the
      -- only evidence this destination can still have.
      v_removed := array_append(v_removed, r_target.account_id);
      v_unknown := array_append(v_unknown, r_target.account_id);
      v_receipt_targets := array_append(v_receipt_targets, r_target.account_id);
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.social_accounts sa
       WHERE sa.id = r_target.account_id
         AND public.tiktok_attempt_account_fingerprint(sa.platform_user_id, v_post.id) = v_receipt.account_fingerprint
    ) THEN
      -- The account is back under the identity the receipt was taken for: the
      -- receipt is this destination's evidence, and no row is invented for it.
      v_unknown := array_append(v_unknown, r_target.account_id);
      v_receipt_targets := array_append(v_receipt_targets, r_target.account_id);
      CONTINUE;
    END IF;

    v_unknown := array_append(v_unknown, r_target.account_id);
    v_writable := array_append(v_writable, r_target.account_id);
  END LOOP;

  IF cardinality(v_blocked) > 0 OR cardinality(v_active) > 0 THEN
    RETURN jsonb_build_object(
      'closed', false,
      'reason', CASE WHEN cardinality(v_blocked) > 0 THEN 'foreign_attempt_pending' ELSE 'active_provider_session' END,
      'retryable', true,
      'blocked_account_ids', to_jsonb(v_blocked),
      'active_account_ids', to_jsonb(v_active)
    );
  END IF;

  -- The receipt has to answer for exactly ONE destination of the scope. Two
  -- candidates cannot be told apart without extra retention, and guessing
  -- would write an outcome for a destination nobody verified.
  IF cardinality(v_receipt_targets) <> 1 THEN
    RETURN jsonb_build_object(
      'closed', false,
      'reason', 'receipt_destination_ambiguous',
      'retryable', true,
      'candidate_account_ids', to_jsonb(v_receipt_targets)
    );
  END IF;

  -- CHANGED: closing a waiting scope never adds a row to it. A sibling that
  -- would need a new ambiguous-destination row is a widening.
  IF v_waiting AND cardinality(v_writable) > 0 THEN
    RETURN jsonb_build_object(
      'closed', false,
      'reason', 'fanout_scope_widened',
      'retryable', false,
      'writable_account_ids', to_jsonb(v_writable)
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.platform_posts pp
     WHERE pp.post_id = v_post.id AND pp.status = 'pending'
  ) THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'post_row_pending', 'retryable', true);
  END IF;

  -- THE WRITE PHASE. Only now, and exactly once per destination. An unknown
  -- sibling is closed with the stable NON-RETRYABLE marker: nothing is
  -- republished, nothing is guessed and no retry offer is written.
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

  v_candidate := v_candidate || jsonb_build_object(
    'fanout_state', 'tiktok_unknown_scope',
    'fanout_unknown_account_ids', to_jsonb(v_unknown),
    'fanout_recovered_at', now(),
    'fanout_recovery_reason', 'these destinations have no result row, so their outcome is unknown and they are not retried automatically'
  );

  -- THE ROLL-UP. The receipt's outcome counts for its own destination: a post
  -- whose video is published is not closed as failed.
  SELECT count(*) FILTER (WHERE pp.status = 'success') INTO v_success
    FROM public.platform_posts pp WHERE pp.id = ANY(v_rows);
  SELECT count(*) INTO v_retained_ok
    FROM public.platform_posts pp WHERE pp.id = ANY(v_retained) AND pp.status = 'success';

  v_status := CASE
    WHEN (v_success + v_retained_ok + CASE WHEN v_receipt.outcome = 'success' THEN 1 ELSE 0 END) > 0
      THEN 'completed'
    ELSE 'failed'
  END;

  v_all_rows := array_cat(v_rows, v_retained);
  SELECT coalesce(jsonb_object_agg(pp.id::text, pp.status), '{}'::jsonb) INTO v_statuses
    FROM public.platform_posts pp WHERE pp.id = ANY(v_all_rows);

  -- Bind a claim to the prepared result snapshot, not merely the parent attempt.
  IF v_candidate -> 'authorized_platform_post_statuses' IS DISTINCT FROM v_statuses
     OR v_candidate ->> 'status' IS DISTINCT FROM v_status THEN
    v_candidate := v_candidate || jsonb_build_object('candidate_id', gen_random_uuid());
  END IF;

  v_candidate := v_candidate || jsonb_build_object(
    'fanout_closed', true,
    'ready', true,
    'status', v_status,
    'original_platform_post_ids', to_jsonb(v_rows),
    'exact_platform_post_ids', to_jsonb(v_rows),
    'retained_platform_post_ids', to_jsonb(v_retained),
    'authorized_platform_post_ids', to_jsonb(v_all_rows),
    'authorized_platform_post_statuses', v_statuses
  );

  -- The parent lock is held for the whole transaction and the status was
  -- verified above, so this writes the state this function decided.
  --
  -- TWO writes, as close_post_fanout does: the status trigger strips the
  -- notification candidate from any row it moves to failed, so the candidate is
  -- written by a statement that does not name the status. One statement lost
  -- the candidate of every receipt-closed FAILURE and nobody was told.
  UPDATE public.posts
     SET status = v_status,
         metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
           'settlement_rollup_at', now(),
           'settlement_rollup_status', v_status,
           'settlement_rollup_processing_started_at', v_attempt),
         posted_at = CASE WHEN v_status = 'completed' THEN coalesce(posted_at, now()) ELSE posted_at END
   WHERE id = v_post.id;

  UPDATE public.posts
     SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{legacy_notification_candidate}', v_candidate, true)
   WHERE id = v_post.id;

  RETURN jsonb_build_object(
    'closed', true,
    'reason', 'closed',
    'retryable', false,
    'status', v_status,
    'receipt_outcome', v_receipt.outcome,
    'unknown_account_ids', to_jsonb(v_unknown),
    'receipt_account_ids', to_jsonb(v_receipt_targets)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.close_tiktok_attempt_receipt_parent(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_tiktok_attempt_receipt_parent(uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. The stale sweep retries the close of a terminal receipt.
--
-- A receipt-owned post used to be skipped for ever, so an early webhook that
-- settled the receipt inside the quiet window, or a blocker that later cleared,
-- left the parent in processing. The sweep now owns the retry: a bounded,
-- rotating pass over the processing posts whose CURRENT attempt holds a
-- terminal receipt with no live row. It calls the same close the webhook
-- calls, makes no provider call, and never falls through to the "Safe to
-- retry" writes for such a post.
--
-- A receipt-owned post is no longer part of the main batch (unless it also owns
-- TikTok fan-out work), so permanently refused posts cannot monopolise the
-- first 50 rows and starve everything behind them.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sweep_stale_processing_posts(
  p_older_than interval DEFAULT '00:20:00'::interval
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_post      record;
  v_account   record;
  v_rcpt      record;
  v_close     jsonb;
  v_posts     integer := 0;
  v_rows      integer := 0;
  v_closed    integer := 0;
  v_refused   integer := 0;
  v_succeeded integer;
  v_tiktok    uuid;
  v_due       boolean;
  v_bucket    bigint := public.tiktok_receipt_rotation_bucket();
  v_message   constant text := 'Publishing was interrupted before it finished. Safe to retry.';
  c_window    constant integer := 20;
BEGIN
  -- THE RECEIPT PASS. A rotating window over the posts that own a terminal
  -- receipt without a live row: every such post is visited within
  -- ceil(total / window) passes, so a post that keeps refusing cannot hide
  -- the ones behind it.
  FOR v_rcpt IN
    WITH owned AS (
      SELECT DISTINCT ON (r.post_id) r.post_id, r.publish_id
        FROM public.tiktok_publish_attempt_receipts r
        JOIN public.posts p ON p.id = r.post_id
       WHERE p.status = 'processing'
         AND r.attempt_started_at IS NOT DISTINCT FROM p.processing_started_at
         AND r.outcome <> 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM public.platform_posts pp
            WHERE pp.post_id = r.post_id
              AND pp.platform = 'tiktok'
              AND pp.response_data ->> 'tiktok_publish_id' = r.publish_id
         )
       ORDER BY r.post_id, r.publish_id
    ), ranked AS (
      SELECT o.post_id, o.publish_id,
             row_number() OVER (ORDER BY o.post_id) - 1 AS rn,
             count(*) OVER () AS total
        FROM owned o
    )
    SELECT k.post_id, k.publish_id
      FROM ranked k
     WHERE mod(mod(k.rn - v_bucket * c_window, k.total) + k.total, k.total) < c_window
     ORDER BY mod(mod(k.rn - v_bucket * c_window, k.total) + k.total, k.total)
     LIMIT c_window
  LOOP
    -- A post a worker is holding right now is simply visited next pass.
    PERFORM 1 FROM public.posts p
      WHERE p.id = v_rcpt.post_id AND p.status = 'processing'
        FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    BEGIN
      v_close := public.close_tiktok_attempt_receipt_parent(v_rcpt.post_id, v_rcpt.publish_id);
    EXCEPTION WHEN OTHERS THEN
      v_close := jsonb_build_object('closed', false, 'reason', 'close_raised', 'retryable', true, 'detail', SQLSTATE);
    END;

    IF coalesce((v_close ->> 'closed')::boolean, false) THEN
      v_closed := v_closed + 1;
      CONTINUE;
    END IF;

    v_refused := v_refused + 1;

    -- A refusal an operator has to know about is written down - once a day per
    -- post and reason, so a post that keeps refusing is one line, not one a
    -- minute. The two transient waits are not worth a row.
    IF coalesce(v_close ->> 'reason', 'unknown') NOT IN ('attempt_may_still_be_running', 'post_row_pending', 'parent_not_processing')
       AND NOT EXISTS (
         SELECT 1 FROM public.system_logs l
          WHERE l.source = 'sweep_stale_processing_posts'
            AND l.created_at > now() - interval '1 day'
            AND l.metadata ->> 'post_id' = v_rcpt.post_id::text
            AND l.metadata ->> 'reason' = coalesce(v_close ->> 'reason', 'unknown')
       ) THEN
      INSERT INTO public.system_logs (source, category, level, message, user_id, metadata)
      SELECT 'sweep_stale_processing_posts', 'post', 'warn',
             'TikTok receipt close refused: ' || coalesce(v_close ->> 'reason', 'unknown'),
             p.user_id,
             jsonb_build_object(
               'post_id', v_rcpt.post_id,
               'reason', coalesce(v_close ->> 'reason', 'unknown'),
               'retryable', coalesce((v_close ->> 'retryable')::boolean, false)
             )
        FROM public.posts p WHERE p.id = v_rcpt.post_id;
    END IF;
  END LOOP;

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
       -- A post whose CURRENT attempt holds a receipt belongs to the receipt
       -- pass above, unless it also owns durable TikTok fan-out work. Leaving
       -- it out of this batch keeps a refusing post from filling the 50 slots.
       AND NOT (
         EXISTS (
           SELECT 1 FROM public.tiktok_publish_attempt_receipts r
            WHERE r.post_id = p.id
              AND r.attempt_started_at IS NOT DISTINCT FROM p.processing_started_at
         )
         AND NOT EXISTS (
           SELECT 1 FROM public.platform_posts pp
            WHERE pp.post_id = p.id
              AND pp.platform = 'tiktok'
              AND jsonb_typeof(pp.response_data -> 'tiktok_attempt') = 'object'
              AND public.youtube_upload_safe_timestamptz(pp.response_data #>> '{tiktok_attempt,attempt_started_at}')
                  IS NOT DISTINCT FROM p.processing_started_at
         )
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

    -- A receipt of the CURRENT attempt still owns this post (it reached this
    -- loop through its fan-out work, or a receipt appeared after the batch was
    -- chosen): a row that says "safe to retry" would offer a second publication
    -- of a video that may exist, so the sweep writes nothing for it.
    IF EXISTS (
      SELECT 1 FROM public.tiktok_publish_attempt_receipts r
       WHERE r.post_id = v_post.id
         AND r.attempt_started_at IS NOT DISTINCT FROM v_post.processing_started_at
    ) THEN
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

  RETURN jsonb_build_object(
    'posts', v_posts,
    'rows_failed', v_rows,
    'receipts_closed', v_closed,
    'receipts_refused', v_refused
  );
END;
$function$;

COMMENT ON FUNCTION public.sweep_stale_processing_posts(interval) IS
  'Marks the posts that have been processing for too long as failed. A post '
  'with an open YouTube upload session is left alone. A destination of a post '
  'with a YouTube upload is closed with a non-retryable reason instead of a '
  'retry offer. A post whose durable TikTok fan-out work is DUE is handed to '
  'that recovery and is never swept. A post whose CURRENT attempt has a terminal '
  'TikTok receipt with no live row has its parent close retried by a bounded, '
  'rotating pass (no provider call) and is never swept; a receipt of an older '
  'attempt never freezes it.';

REVOKE ALL ON FUNCTION public.sweep_stale_processing_posts(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_stale_processing_posts(interval) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. The saved-event claim skips evidence that cannot apply and rotates.
--
-- A publish id is claimable only when
--   * a saved event carries the identity the receipt was taken for (an event of
--     another identity is refused by the settlement and never applied, so it
--     must not hold a slot),
--   * no such event contradicts the receipt's stored outcome (a contradiction
--     is never applied either),
--   * exactly one receipt answers for it (two are ambiguous), and
--   * no live row exists.
-- The window then rotates over the eligible ids, so one that keeps being
-- blocked by its parent is revisited instead of being returned first for ever.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_tiktok_publish_receipt_events(
  p_limit integer DEFAULT 5
)
RETURNS TABLE (publish_id text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limit  integer := greatest(1, least(coalesce(p_limit, 5), 20));
  v_bucket bigint := public.tiktok_receipt_rotation_bucket();
BEGIN
  RETURN QUERY
  WITH eligible AS (
    SELECT e.publish_id AS pid
      FROM public.tiktok_webhook_events e
      JOIN public.tiktok_publish_attempt_receipts r ON r.publish_id = e.publish_id
     WHERE e.applied_at IS NULL
       AND e.event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
       AND e.user_openid IS NOT NULL
       AND r.account_fingerprint = public.tiktok_attempt_account_fingerprint(e.user_openid, r.post_id)
       AND (SELECT count(*) FROM public.tiktok_publish_attempt_receipts r2 WHERE r2.publish_id = e.publish_id) = 1
       AND NOT EXISTS (
         SELECT 1 FROM public.platform_posts pp
          WHERE pp.platform = 'tiktok'
            AND pp.response_data ->> 'tiktok_publish_id' = e.publish_id
       )
     GROUP BY e.publish_id
    HAVING NOT bool_or(
      r.outcome <> 'pending'
      AND r.outcome IS DISTINCT FROM CASE WHEN e.event = 'post.publish.failed' THEN 'failed' ELSE 'success' END
    )
  ), ranked AS (
    SELECT g.pid,
           row_number() OVER (ORDER BY g.pid) - 1 AS rn,
           count(*) OVER () AS total
      FROM eligible g
  )
  SELECT k.pid
    FROM ranked k
   WHERE mod(mod(k.rn - v_bucket * v_limit, k.total) + k.total, k.total) < v_limit
   ORDER BY mod(mod(k.rn - v_bucket * v_limit, k.total) + k.total, k.total)
   LIMIT v_limit;
END;
$$;

COMMENT ON FUNCTION public.claim_tiktok_publish_receipt_events(integer) IS
  'The publish ids of saved, unapplied TikTok events whose result row is gone '
  'with the account and whose attempt receipt still answers for them: the '
  'event carries the receipt''s identity, does not contradict its outcome, and '
  'exactly one receipt exists. A rotating window, so a publish id that keeps '
  'being blocked is revisited rather than repeated. Bounded, service-role '
  'only, no provider call.';

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_receipt_events(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_receipt_events(integer)
  TO service_role;

NOTIFY pgrst, 'reload schema';
