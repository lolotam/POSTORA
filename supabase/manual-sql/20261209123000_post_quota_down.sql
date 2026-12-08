-- ============================================================================
-- Post quota by publish date -- the DOWN script of PR 1.
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 8 (rollback and the complete object inventory).
--
-- Purpose: remove every object PR 1 added and restore every object PR 1
--          changed, so the schema dump with ACLs equals the dump taken before
--          PR 1. This is the rehearsed rollback of test 57.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: there is nothing to roll back to; re-running PR 1 is the way
--          forward. The script is idempotent: every statement is guarded, so a
--          second run is a no-op.
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- ORDER (the reverse of section 4.7)
--   1. the four triggers of PR 1;
--   2. the functions of PR 1 and the changed retry predicate;
--   3. the table and its index;
--   4. the index of the count;
--   5. the four columns;
--   6. the creation-date constraint;
--   7. the partner key back to not deferrable;
--   8. the previous bodies and ACLs of the functions PR 1 changed;
--   9. the two settings rows.
--
-- WHAT IT LEAVES BEHIND
--   The creation dates the backfill filled for the rows that had none. That
--   data is harmless: the column is NOT NULL from now on anyway, and the
--   value the backfill wrote is the value the reservation rule uses.
--   Nothing is restored from a snapshot.
--
-- WARNING
--   This script drops columns. Run it only after the production steps 1 and 2
--   (the schema step and the backfill) are known to be the problem, and only
--   on an owner card.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The triggers of PR 1
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_posts_admit_update ON public.posts;
DROP TRIGGER IF EXISTS trg_posts_admit_insert ON public.posts;
DROP TRIGGER IF EXISTS trg_zzz_posts_compute_reservation ON public.posts;
DROP TRIGGER IF EXISTS trg_posts_a_guard_public_write ON public.posts;

-- ---------------------------------------------------------------------------
-- 2. The functions of PR 1
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.posts_admit_reservations();
DROP FUNCTION IF EXISTS public.posts_compute_reservation();
DROP FUNCTION IF EXISTS public.posts_guard_public_write();
DROP FUNCTION IF EXISTS public.publish_request_is_retry(posts);
DROP FUNCTION IF EXISTS public.claim_post_processing(uuid, timestamptz, boolean, timestamptz);
DROP FUNCTION IF EXISTS public.post_admit_retry_targets(uuid, uuid, uuid[]);
DROP FUNCTION IF EXISTS public.post_repair_reservation(uuid);
DROP FUNCTION IF EXISTS public.admin_post_quota_usage(uuid[]);
DROP FUNCTION IF EXISTS public.post_quota_status(timestamptz, uuid);
DROP FUNCTION IF EXISTS public.post_quota_check_self(timestamptz, uuid);
DROP FUNCTION IF EXISTS public.post_quota_check_service(uuid, timestamptz, uuid);
DROP FUNCTION IF EXISTS public.post_quota_next_local_midnight(text, date);
DROP FUNCTION IF EXISTS public.post_quota_usage_creation_date(uuid, text);
-- The counting functions take the exclusion argument, so the four-argument
-- form is the one that is live. The three-argument form is dropped as well:
-- it is the shape an earlier build of PR 1 installed, and leaving it behind
-- would keep an ambiguous overload alive.
DROP FUNCTION IF EXISTS public.post_quota_usage(uuid, date, text, uuid);
DROP FUNCTION IF EXISTS public.post_quota_usage(uuid, date, text);
DROP FUNCTION IF EXISTS public.post_tiktok_daily_usage(uuid, uuid, date, uuid);
DROP FUNCTION IF EXISTS public.post_tiktok_daily_usage(uuid, uuid, date);
DROP FUNCTION IF EXISTS public.post_legacy_reservation(posts);
DROP FUNCTION IF EXISTS public.post_plan_name(uuid);
DROP FUNCTION IF EXISTS public.post_tiktok_targets(uuid, text[], jsonb);
DROP FUNCTION IF EXISTS public.post_quota_timezone(uuid);
DROP FUNCTION IF EXISTS public.post_tiktok_daily_cap_setting();
DROP FUNCTION IF EXISTS public.post_public_guard_enabled();
DROP FUNCTION IF EXISTS public.post_quota_mode();

-- ---------------------------------------------------------------------------
-- 3. The retry additions table
-- ---------------------------------------------------------------------------
DROP TABLE IF EXISTS public.post_tiktok_retry_additions;

-- ---------------------------------------------------------------------------
-- 4. The index of the count
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_posts_user_reservation;

-- ---------------------------------------------------------------------------
-- 5. The four server-owned columns
-- ---------------------------------------------------------------------------
ALTER TABLE public.posts DROP COLUMN IF EXISTS reservation_rule_version;
ALTER TABLE public.posts DROP COLUMN IF EXISTS retry_request_at;
ALTER TABLE public.posts DROP COLUMN IF EXISTS tiktok_reserved_account_ids;
ALTER TABLE public.posts DROP COLUMN IF EXISTS reservation_at;

-- ---------------------------------------------------------------------------
-- 6. The creation-date constraint
-- ---------------------------------------------------------------------------
ALTER TABLE public.posts DROP CONSTRAINT IF EXISTS posts_created_at_not_null;

-- ---------------------------------------------------------------------------
-- 7. The partner key back to not deferrable
-- ---------------------------------------------------------------------------
-- The constraint name is read from the catalog, never assumed.
DO $fk$
DECLARE
  v_name text;
BEGIN
  SELECT c.conname INTO v_name
    FROM pg_constraint c
   WHERE c.conrelid = 'public.partner_api_posts'::regclass
     AND c.contype = 'f'
     AND c.conkey = ARRAY[
       (SELECT attnum FROM pg_attribute
         WHERE attrelid = 'public.partner_api_posts'::regclass AND attname = 'post_id')];

  IF v_name IS NULL THEN
    RETURN;
  END IF;

  EXECUTE format('ALTER TABLE public.partner_api_posts DROP CONSTRAINT %I', v_name);
  EXECUTE format(
    'ALTER TABLE public.partner_api_posts ADD CONSTRAINT %I FOREIGN KEY (post_id) REFERENCES public.posts(id) ON DELETE CASCADE',
    v_name);
END
$fk$;

-- ---------------------------------------------------------------------------
-- 8. The previous bodies and ACLs of the functions PR 1 changed
-- ---------------------------------------------------------------------------
-- The bodies below are the ones that were live before PR 1, copied from the
-- migrations that installed them. The inventory script next to this file
-- prints the same bodies from the catalog, so the two can be compared.

-- can_create_post: 20260823140200 (SECURITY DEFINER), with the anon grant
-- of 20260804120000.
CREATE OR REPLACE FUNCTION public.can_create_post(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max_day integer;
  v_max_month integer;
  v_posts_today integer;
  v_posts_month integer;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN false;
  END IF;

  IF public.has_role(p_user_id, 'admin'::public.app_role) THEN
    RETURN true;
  END IF;

  SELECT e.max_posts_per_day, e.max_posts_per_month
  INTO v_max_day, v_max_month
  FROM public.effective_user_quotas(p_user_id) e;

  SELECT COUNT(*)::integer INTO v_posts_today
  FROM public.posts
  WHERE user_id = p_user_id AND created_at >= date_trunc('day', now());

  SELECT COUNT(*)::integer INTO v_posts_month
  FROM public.posts
  WHERE user_id = p_user_id AND created_at >= date_trunc('month', now());

  IF v_max_day IS DISTINCT FROM -1 AND v_posts_today >= v_max_day THEN
    RETURN false;
  END IF;

  IF v_max_month IS DISTINCT FROM -1 AND v_posts_month >= v_max_month THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

-- The access of the baseline: PUBLIC may execute it, and so may the browser
-- roles. PR 1 took the PUBLIC right away; the rollback gives it back, because
-- the baseline never took it away.
GRANT EXECUTE ON FUNCTION public.can_create_post(uuid) TO PUBLIC, anon, authenticated, service_role;

-- enforce_post_quota_on_insert: 20260823140300, unchanged.
CREATE OR REPLACE FUNCTION public.enforce_post_quota_on_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max_day integer;
  v_max_month integer;
  v_posts_today integer;
  v_posts_month integer;
  v_next_day timestamptz := date_trunc('day', now()) + interval '1 day';
  v_next_month timestamptz := date_trunc('month', now()) + interval '1 month';
BEGIN
  IF NEW.user_id IS NULL THEN
    RAISE EXCEPTION 'POST_QUOTA_DENIED: user_id is required'
      USING ERRCODE = 'check_violation';
  END IF;

  IF public.has_role(NEW.user_id, 'admin'::public.app_role) THEN
    RETURN NEW;
  END IF;

  -- The row exists to be locked and to hold counters. Limits stay NULL.
  INSERT INTO public.user_quotas (
    user_id, posts_this_month, posts_today, quota_reset_date, daily_reset_date,
    max_profiles, max_social_accounts, max_posts_per_month,
    max_posts_per_day, max_media_uploads_per_day
  ) VALUES (
    NEW.user_id, 0, 0, v_next_month, v_next_day,
    NULL, NULL, NULL, NULL, NULL
  )
  ON CONFLICT (user_id) DO NOTHING;

  -- Serialize concurrent inserts for this user.
  PERFORM 1 FROM public.user_quotas WHERE user_id = NEW.user_id FOR UPDATE;

  SELECT e.max_posts_per_day, e.max_posts_per_month
  INTO v_max_day, v_max_month
  FROM public.effective_user_quotas(NEW.user_id) e;

  SELECT COUNT(*)::integer INTO v_posts_today
  FROM public.posts
  WHERE user_id = NEW.user_id AND created_at >= date_trunc('day', now());

  SELECT COUNT(*)::integer INTO v_posts_month
  FROM public.posts
  WHERE user_id = NEW.user_id AND created_at >= date_trunc('month', now());

  IF v_max_day IS DISTINCT FROM -1 AND v_posts_today >= v_max_day THEN
    RAISE EXCEPTION 'POST_QUOTA_DAILY_EXCEEDED: Daily post limit of % reached. Upgrade your plan or try again tomorrow.', v_max_day
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_max_month IS DISTINCT FROM -1 AND v_posts_month >= v_max_month THEN
    RAISE EXCEPTION 'POST_QUOTA_MONTHLY_EXCEEDED: Monthly post limit of % reached. Upgrade your plan or wait until next month.', v_max_month
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.user_quotas
  SET posts_today       = v_posts_today + 1,
      posts_this_month  = v_posts_month + 1,
      daily_reset_date  = v_next_day,
      quota_reset_date  = v_next_month,
      updated_at        = now()
  WHERE user_id = NEW.user_id;

  RETURN NEW;
END;
$$;

-- partner_create_post: 20260902150000.
CREATE OR REPLACE FUNCTION public.partner_create_post(
  p_workspace_id         UUID,
  p_key_id               UUID,
  p_user_id              UUID,
  p_caption              TEXT,
  p_platforms            TEXT[],
  p_media_file_ids       UUID[],
  p_selected_account_ids UUID[],
  p_scheduled_at         TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
  v_row JSONB;
  v_distinct_targets INTEGER;
  v_matching_targets INTEGER;
  v_distinct_media INTEGER;
  v_matching_media INTEGER;
BEGIN
  -- TENANCY IS ENFORCED HERE, not only in the TypeScript caller. The binding
  -- row this function writes becomes the authorisation grant for every
  -- /v1/posts route, so a caller that pairs user A's accounts with workspace
  -- B -- a refactor, a second caller, a hand-typed service-role call -- would
  -- hand B every read and mutation on A's post. Refused with the same
  -- ERRCODE the Phase 7 seam uses for its cross-tenant pairing.
  IF p_key_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.partner_api_keys k
     WHERE k.id = p_key_id AND k.workspace_id = p_workspace_id
  ) THEN
    RAISE EXCEPTION 'partner_create_post: key % is not in workspace % (cross-tenant pairing refused)',
      p_key_id, p_workspace_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT count(DISTINCT t) INTO v_distinct_targets FROM unnest(p_selected_account_ids) AS t;
  IF coalesce(v_distinct_targets, 0) = 0 THEN
    RAISE EXCEPTION 'partner_create_post: at least one target account is required'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(DISTINCT sa.id) INTO v_matching_targets
    FROM public.social_accounts sa
   WHERE sa.id = ANY (p_selected_account_ids)
     AND sa.workspace_id = p_workspace_id
     AND sa.user_id = p_user_id;
  IF v_matching_targets <> v_distinct_targets THEN
    RAISE EXCEPTION 'partner_create_post: a target account is not owned by user % in workspace % (cross-tenant pairing refused)',
      p_user_id, p_workspace_id USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT count(DISTINCT m) INTO v_distinct_media FROM unnest(coalesce(p_media_file_ids, ARRAY[]::uuid[])) AS m;
  IF v_distinct_media > 0 THEN
    SELECT count(DISTINCT mf.id) INTO v_matching_media
      FROM public.media_files mf
     WHERE mf.id = ANY (p_media_file_ids) AND mf.workspace_id = p_workspace_id;
    IF v_matching_media <> v_distinct_media THEN
      RAISE EXCEPTION 'partner_create_post: a media file is not in workspace % (cross-tenant pairing refused)',
        p_workspace_id USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  INSERT INTO public.posts (
    user_id, caption, platforms, media_file_ids, status, scheduled_at,
    metadata, source
  ) VALUES (
    p_user_id,
    coalesce(p_caption, ''),
    coalesce(p_platforms, ARRAY[]::text[]),
    coalesce(p_media_file_ids, ARRAY[]::uuid[]),
    CASE WHEN p_scheduled_at IS NULL THEN 'pending' ELSE 'scheduled' END,
    NULL,  -- set below, after the binding row exists
    jsonb_build_object(
      'selected_account_ids',
      to_jsonb(coalesce(p_selected_account_ids, ARRAY[]::uuid[]))
    ),
    'partner_api'
  )
  RETURNING id INTO v_id;

  INSERT INTO public.partner_api_posts (post_id, workspace_id, key_id)
  VALUES (v_id, p_workspace_id, p_key_id);

  IF p_scheduled_at IS NOT NULL THEN
    -- Fires trg_partner_post_scheduled with the binding row visible; the
    -- create and the post.scheduled enqueue commit or roll back together.
    UPDATE public.posts SET scheduled_at = p_scheduled_at WHERE id = v_id;
  END IF;

  SELECT to_jsonb(p) INTO v_row FROM public.posts p WHERE p.id = v_id;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.partner_create_post(UUID, UUID, UUID, TEXT, TEXT[], UUID[], UUID[], TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_create_post(UUID, UUID, UUID, TEXT, TEXT[], UUID[], UUID[], TIMESTAMPTZ)
  TO service_role;

-- request_post_retry: 20261118190000.
CREATE OR REPLACE FUNCTION public.request_post_retry(
  p_post_id uuid,
  p_user_id uuid,
  p_account_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_targets uuid[];
  v_platforms text[];
  v_requested_at timestamptz := now();
BEGIN
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  IF v_post.status NOT IN ('failed', 'completed')
     OR v_post.source IS NOT DISTINCT FROM 'tiktok_review'
     OR (v_post.action_claim_id IS NOT NULL AND v_post.action_claimed_at > now() - interval '15 minutes') THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_retryable');
  END IF;

  IF p_account_ids IS NOT NULL AND cardinality(p_account_ids) > 0 THEN
    SELECT array_agg(DISTINCT sa.id) INTO v_targets
      FROM public.social_accounts sa
     WHERE sa.id = ANY (p_account_ids)
       AND sa.user_id = p_user_id;
  ELSE
    SELECT array_agg(DISTINCT pp.social_account_id) INTO v_targets
      FROM public.platform_posts pp
      JOIN public.social_accounts sa ON sa.id = pp.social_account_id
     WHERE pp.post_id = p_post_id
       AND pp.status = 'failed'
       AND sa.user_id = p_user_id
       AND NOT (
         pp.platform = 'threads'
         AND pp.response_data #>> '{deferred,media_type}' = 'IMAGE'
         AND pp.response_data #>> '{deferred,publish_outcome}' IS NOT DISTINCT FROM 'uncertain'
       );
  END IF;

  -- A destination that is not safe to publish to again is not a target: an
  -- unknown or cancelled outcome, a deferred Threads image, a YouTube upload
  -- that may have created a video, and a publish that is still going out.
  -- The reason is one function, so the agent gate below answers the same
  -- question the same way.
  SELECT array_agg(t) INTO v_targets
    FROM unnest(coalesce(v_targets, ARRAY[]::uuid[])) AS t
   WHERE NOT EXISTS (SELECT 1 FROM public.instagram_story_jobs sj
                      WHERE sj.post_id=p_post_id AND sj.social_account_id=t AND sj.result_id IS NOT NULL)
     AND public.post_retry_block_reason(p_post_id, t) IS NULL
     -- A result that succeeded is not published again. Instagram is the
     -- exception: an account whose story went live still has its failed feed
     -- post to publish.
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_posts pp
        WHERE pp.post_id = p_post_id
          AND pp.social_account_id = t
          AND pp.status = 'success'
          AND NOT (pp.platform = 'instagram'
                   AND EXISTS (SELECT 1 FROM public.platform_posts failed
                                WHERE failed.post_id = p_post_id
                                  AND failed.social_account_id = t
                                  AND failed.status = 'failed'))
     );

  IF v_targets IS NULL OR cardinality(v_targets) = 0 THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'no_targets');
  END IF;

  SELECT array_agg(DISTINCT sa.platform) INTO v_platforms
    FROM public.social_accounts sa
   WHERE sa.id = ANY (v_targets);

  -- The failed rows the retry replaces are deleted. The rows that carry the
  -- evidence of what happened stay: an unknown or cancelled outcome keeps its
  -- row, a deferred Threads image keeps its row, and a destination with a
  -- YouTube upload keeps its row.
  DELETE FROM public.platform_posts
   WHERE post_id = p_post_id
     AND status = 'failed'
     AND social_account_id = ANY (v_targets)
     AND NOT EXISTS (SELECT 1 FROM public.instagram_story_jobs sj WHERE sj.result_id=platform_posts.id)
     AND NOT (
       platform = 'threads'
       AND response_data #>> '{deferred,media_type}' = 'IMAGE'
       AND response_data #>> '{deferred,publish_outcome}' IS NOT DISTINCT FROM 'uncertain'
     )
     -- An unknown or cancelled outcome keeps its row: it is the record of what
     -- happened, and it is the evidence that the destination is not retryable.
     -- The coalesce matters: a row without the marker must still be deleted,
     -- because `NOT (NULL IN (...))` is NULL and would keep it for ever.
     AND coalesce(response_data ->> 'publish_outcome', '') NOT IN ('uncertain', 'cancelled')
     AND NOT EXISTS (
       SELECT 1 FROM public.youtube_upload_sessions ys
        WHERE ys.post_id = platform_posts.post_id
          AND ys.social_account_id = platform_posts.social_account_id
          AND ys.state IN ('reconcile', 'open', 'uploaded')
     );

  UPDATE public.posts
     SET status = 'pending',
         publish_requested_at = v_requested_at,
         metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
                    || jsonb_build_object(
           'retry_request', jsonb_build_object(
             'requested_at', v_requested_at,
             'account_ids', to_jsonb(v_targets),
             'platforms', to_jsonb(v_platforms),
             'prior_status', v_post.status
           )
         )
   WHERE id = p_post_id;

  RETURN jsonb_build_object(
    'status', 'accepted',
    'requested_at', v_requested_at,
    'account_ids', to_jsonb(v_targets),
    'platforms', to_jsonb(v_platforms)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) TO service_role;

-- request_immediate_publish: 20261106120000.
CREATE OR REPLACE FUNCTION public.request_immediate_publish(p_post_id uuid, p_user_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post record;
  v_requested_at timestamptz := now();
BEGIN
  -- Row lock first, as request_post_retry does, so a retry committing in
  -- between cannot be overwritten by a decision made on the older row.
  SELECT status, source, scheduled_at, publish_requested_at, metadata
    INTO v_post
    FROM public.posts
   WHERE id = p_post_id
     AND user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND
     OR v_post.status NOT IN ('pending', 'scheduled')
     OR v_post.source IS NOT DISTINCT FROM 'tiktok_review' THEN
    RETURN NULL;
  END IF;

  IF public.publish_request_is_retry(v_post.publish_requested_at, v_post.metadata) THEN
    RETURN v_post.publish_requested_at;
  END IF;

  -- scheduled_at is written only when the post is actually scheduled.
  IF v_post.scheduled_at IS NULL THEN
    UPDATE public.posts SET publish_requested_at = v_requested_at WHERE id = p_post_id;
  ELSE
    UPDATE public.posts
       SET publish_requested_at = v_requested_at,
           scheduled_at = v_requested_at
     WHERE id = p_post_id;
  END IF;

  RETURN v_requested_at;
END;
$$;

REVOKE ALL ON FUNCTION public.request_immediate_publish(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_immediate_publish(uuid, uuid) TO service_role;

-- posts_drop_request_on_reschedule: 20261106120000.
CREATE OR REPLACE FUNCTION public.posts_drop_request_on_reschedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     AND OLD.publish_requested_at IS NOT NULL
     AND NEW.publish_requested_at IS NOT DISTINCT FROM OLD.publish_requested_at
     AND NOT public.publish_request_is_retry(OLD.publish_requested_at, NEW.metadata) THEN
    NEW.publish_requested_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.posts_drop_request_on_reschedule() FROM PUBLIC, anon, authenticated;

-- publish_request_is_retry: 20261106120000, the two-argument form.
CREATE OR REPLACE FUNCTION public.publish_request_is_retry(p_requested_at timestamptz, p_metadata jsonb)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  RETURN coalesce((p_metadata -> 'retry_request' ->> 'requested_at')::timestamptz = p_requested_at, false);
EXCEPTION WHEN data_exception THEN
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.publish_request_is_retry(timestamptz, jsonb) FROM PUBLIC, anon, authenticated;

-- claim_post_action_processing: 20261118220000.
CREATE OR REPLACE FUNCTION public.claim_post_action_processing(
  p_post_id uuid,
  p_user_id uuid,
  p_action_claim_id uuid,
  p_target_account_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_post public.posts%ROWTYPE;
  v_targets uuid[];
  v_blocked jsonb;
  v_processing_started_at timestamptz := clock_timestamp();
BEGIN
  IF p_post_id IS NULL OR p_user_id IS NULL OR p_action_claim_id IS NULL THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'missing_argument');
  END IF;

  -- THE PARENT LOCK. Everything below is read under it, so a durable writer
  -- that marks a destination while this call waits cannot be invisible: the
  -- two are ordered, not racing.
  SELECT * INTO v_post
    FROM public.posts
   WHERE id = p_post_id AND user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_found');
  END IF;

  -- THE EXACT LIVE LEASE. The lease is the identity of the run that asked
  -- for this publish: a claim that is not the one on the row, or one whose
  -- lease has run out, is not allowed to publish. The lease is fifteen
  -- minutes, the length `mcp_claim_post_action` takes.
  IF v_post.action_claim_id IS DISTINCT FROM p_action_claim_id
     OR v_post.action_claimed_at IS NULL
     OR v_post.action_claimed_at <= now() - interval '15 minutes' THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'claim_not_live');
  END IF;

  -- A post that has not finished is being published by somebody else. An
  -- expired lease does not change that: the claim proves that an agent
  -- stopped, not that the publish stopped.
  IF v_post.status IS NULL OR v_post.status NOT IN ('failed', 'completed') THEN
    --
    -- The status of the post is reported under its OWN name. Two keys with
    -- the same name in one object keep the LAST one, so the refusal used to
    -- be read as the status of the post, and a caller could not tell a
    -- refusal from a claim.
    RETURN jsonb_build_object('status', 'refused', 'reason', 'not_terminal', 'current_status', v_post.status);
  END IF;

  -- The targets are the caller's own accounts. A target of somebody else is
  -- not a target at all.
  SELECT array_agg(DISTINCT sa.id ORDER BY sa.id) INTO v_targets
    FROM public.social_accounts sa
   WHERE sa.id = ANY (p_target_account_ids)
     AND sa.user_id = p_user_id;

  IF v_targets IS NULL OR cardinality(v_targets) = 0 THEN
    RETURN jsonb_build_object('status', 'refused', 'reason', 'no_targets');
  END IF;

  -- THE DURABLE ADMISSIBILITY OF EVERY TARGET, read under the parent lock.
  -- The caller's snapshot was taken before this call, and a marker may have
  -- been written since: that marker is what this read finds.
  WITH reasons AS (
    SELECT t AS account_id,
           public.post_retry_block_reason(p_post_id, t) AS reason
      FROM unnest(v_targets) AS t
  )
  SELECT jsonb_agg(jsonb_build_object('account_id', s.account_id, 'reason', s.reason) ORDER BY s.account_id)
    INTO v_blocked
    FROM (
      SELECT r.account_id,
             COALESCE(
               r.reason,
               CASE WHEN EXISTS (
                 SELECT 1 FROM public.platform_posts pp
                  WHERE pp.post_id = p_post_id
                    AND pp.social_account_id = r.account_id
                    AND pp.status = 'success'
               ) THEN 'already_published' END
             ) AS reason
        FROM reasons r
    ) s
   WHERE s.reason IS NOT NULL;

  IF v_blocked IS NOT NULL THEN
    RETURN jsonb_build_object(
      'status', 'refused',
      'reason', 'targets_not_admissible',
      'blocked', v_blocked
    );
  END IF;

  -- The whole gate passed. Only now does the parent move to `processing`.
  UPDATE public.posts
     SET status = 'processing',
         processing_started_at = v_processing_started_at
   WHERE id = p_post_id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'status', 'claimed',
    'processing_started_at', v_processing_started_at,
    'account_ids', to_jsonb(v_targets)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 8b. The review submission of the baseline (Appendix A r4805463394)
-- ---------------------------------------------------------------------------
-- The baseline body of 20261002150000_tiktok_review_lifecycle.sql, with the
-- schedule validation of the baseline: a scheduled review may not be
-- consented for a time in the past.
CREATE OR REPLACE FUNCTION public.tiktok_review_submit(
  p_user_id uuid,
  p_draft_id uuid,
  p_expected_revision integer,
  p_request_id uuid,
  p_mode text,
  p_scheduled_at timestamptz,
  p_time_zone text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.tiktok_review_submissions%ROWTYPE;
  v_draft public.tiktok_review_drafts%ROWTYPE;
  v_settings jsonb;
  v_disclose boolean;
  v_your_brand boolean;
  v_branded_content boolean;
  v_submission_id uuid;
  v_post_id uuid;
  v_dispatch_state text;
  v_post_status text;
  v_metadata jsonb;
BEGIN
  -- 1. Idempotent replay: the same user + request_id returns the original
  -- submission, never a second post.
  SELECT * INTO v_existing
  FROM public.tiktok_review_submissions s
  WHERE s.user_id = p_user_id AND s.request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.draft_id <> p_draft_id THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_REUSED' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object(
      'submission_id', v_existing.id,
      'post_id', v_existing.post_id,
      'mode', v_existing.mode,
      'scheduled_at', v_existing.scheduled_at,
      'dispatch_state', v_existing.dispatch_state,
      'created', false
    );
  END IF;

  -- 2. Lock the draft and validate the transition.
  SELECT * INTO v_draft
  FROM public.tiktok_review_drafts d
  WHERE d.id = p_draft_id AND d.user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_NOT_FOUND' USING ERRCODE = 'P0001';
  END IF;
  IF v_draft.revision <> p_expected_revision THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_REVISION_CONFLICT' USING ERRCODE = 'P0001';
  END IF;
  -- A concurrent call with the same request_id may have committed while this
  -- one waited on the row lock; replay its result instead of refusing.
  SELECT * INTO v_existing
  FROM public.tiktok_review_submissions s
  WHERE s.user_id = p_user_id AND s.request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.draft_id <> p_draft_id THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_REQUEST_REUSED' USING ERRCODE = 'P0001';
    END IF;
    RETURN jsonb_build_object(
      'submission_id', v_existing.id,
      'post_id', v_existing.post_id,
      'mode', v_existing.mode,
      'scheduled_at', v_existing.scheduled_at,
      'dispatch_state', v_existing.dispatch_state,
      'created', false
    );
  END IF;
  IF v_draft.state <> 'pending_review' THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_INVALID_STATE' USING ERRCODE = 'P0001';
  END IF;
  IF v_draft.media_file_id IS NULL THEN
    RAISE EXCEPTION 'TIKTOK_REVIEW_MEDIA_REQUIRED' USING ERRCODE = 'P0001';
  END IF;
  IF p_mode = 'scheduled' THEN
    IF p_scheduled_at IS NULL OR p_scheduled_at <= now() THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
    END IF;
  ELSIF p_mode = 'now' THEN
    IF p_scheduled_at IS NOT NULL THEN
      RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    RAISE EXCEPTION 'TIKTOK_REVIEW_SCHEDULE_INVALID' USING ERRCODE = 'P0001';
  END IF;

  -- 3. Build the published snapshot from the locked draft row, not from
  -- handler input, so the published post is exactly the reviewed revision.
  v_settings := COALESCE(v_draft.settings, '{}'::jsonb);
  v_disclose := COALESCE(v_settings->'disclose' = 'true'::jsonb, false);
  v_your_brand := COALESCE(v_settings->'yourBrand' = 'true'::jsonb, false);
  v_branded_content := COALESCE(v_settings->'brandedContent' = 'true'::jsonb, false);

  -- gen_random_uuid() is built into pg_catalog (PG13+), which is always on
  -- the search path, so the pinned search_path needs no extensions schema.
  v_submission_id := gen_random_uuid();
  v_dispatch_state :=
    CASE WHEN p_mode = 'scheduled' THEN 'scheduled' ELSE 'pending_dispatch' END;
  v_post_status :=
    CASE WHEN p_mode = 'scheduled' THEN 'scheduled' ELSE 'pending' END;

  v_metadata := jsonb_build_object(
    'selected_account_ids', jsonb_build_array(v_draft.social_account_id),
    'schedule_timezone', p_time_zone,
    'tiktok_review_submission_id', v_submission_id,
    'tiktok_privacy_level', v_settings->>'privacy',
    'tiktok_title', v_draft.caption,
    'tiktok_allow_comment', COALESCE(v_settings->'allowComment' = 'true'::jsonb, false),
    'tiktok_allow_duet', COALESCE(v_settings->'allowDuet' = 'true'::jsonb, false),
    'tiktok_allow_stitch', COALESCE(v_settings->'allowStitch' = 'true'::jsonb, false),
    'tiktok_ai_generated', COALESCE(v_settings->'aiGenerated' = 'true'::jsonb, false),
    'tiktok_disclose_content', v_disclose,
    'tiktok_your_brand', (v_disclose AND v_your_brand),
    'tiktok_branded_content', (v_disclose AND v_branded_content)
  );

  INSERT INTO public.posts (
    user_id, caption, platforms, media_file_ids, status, scheduled_at,
    source, metadata
  ) VALUES (
    p_user_id,
    v_draft.caption,
    ARRAY['tiktok'],
    ARRAY[v_draft.media_file_id],
    v_post_status,
    p_scheduled_at,
    'tiktok_review',
    v_metadata
  )
  RETURNING id INTO v_post_id;

  -- 4. Consent receipt: bound to user, account, revision, media, settings and
  -- the requested publish time.
  INSERT INTO public.tiktok_review_submissions (
    id, draft_id, user_id, social_account_id, revision, request_id,
    post_id, mode, scheduled_at, time_zone, snapshot, consented_at, dispatch_state
  ) VALUES (
    v_submission_id,
    v_draft.id,
    p_user_id,
    v_draft.social_account_id,
    v_draft.revision,
    p_request_id,
    v_post_id,
    p_mode,
    p_scheduled_at,
    p_time_zone,
    jsonb_build_object(
      'caption', v_draft.caption,
      'media_file_id', v_draft.media_file_id,
      'media_duration_sec', v_draft.media_duration_sec,
      'settings', v_settings,
      'social_account_id', v_draft.social_account_id,
      'revision', v_draft.revision
    ),
    now(),
    v_dispatch_state
  );

  -- 5. The draft is consumed.
  UPDATE public.tiktok_review_drafts
  SET state = 'submitted'
  WHERE id = p_draft_id AND user_id = p_user_id;

  RETURN jsonb_build_object(
    'submission_id', v_submission_id,
    'post_id', v_post_id,
    'mode', p_mode,
    'scheduled_at', p_scheduled_at,
    'dispatch_state', v_dispatch_state,
    'created', true
  );
END;
$$;

-- The baseline carries no comment on this function, so the rollback removes
-- the one PR 1 wrote.
COMMENT ON FUNCTION public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text) IS NULL;

REVOKE ALL ON FUNCTION public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_review_submit(uuid, uuid, integer, uuid, text, timestamptz, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 8c. The browser writes to platform_posts (Appendix A r4805463481)
-- ---------------------------------------------------------------------------
-- The baseline policies, exactly: a browser may write a result row of its own
-- post, and PR 1 closed that door. The rollback opens it again.
DROP POLICY IF EXISTS "Users can insert own platform posts" ON public.platform_posts;
DROP POLICY IF EXISTS "Users can update own platform posts" ON public.platform_posts;

CREATE POLICY "Users can insert own platform posts"
  ON public.platform_posts FOR INSERT
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.posts
    WHERE posts.id = platform_posts.post_id
    AND posts.user_id = auth.uid()
  ));

CREATE POLICY "Users can update own platform posts"
ON public.platform_posts
FOR UPDATE
USING (EXISTS (
  SELECT 1 FROM public.posts
  WHERE posts.id = platform_posts.post_id
  AND posts.user_id = auth.uid()
));

-- The table privileges of the baseline: a browser may write and delete its own
-- result rows again.
GRANT ALL ON TABLE public.platform_posts TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8d. The comments of the baseline
-- ---------------------------------------------------------------------------
-- PR 1 rewrote the comment of every function it changed, and a comment is
-- part of the catalog: the inventory digest of test 57 reads it. The comments
-- below are the ones the catalog carried before PR 1, read from the catalog
-- itself and not from the migration that installed the function.
COMMENT ON FUNCTION public.can_create_post(uuid) IS
  'True if under daily/monthly post limits from effective_user_quotas(). Admins always true.';

COMMENT ON FUNCTION public.enforce_post_quota_on_insert() IS NULL;

COMMENT ON FUNCTION public.partner_create_post(uuid, uuid, uuid, text, text[], uuid[], uuid[], timestamptz) IS NULL;

COMMENT ON FUNCTION public.request_post_retry(uuid, uuid, uuid[]) IS
  'The accepted retry contract, plus the exclusion of a YouTube upload that needs manual reconciliation or that already holds a receipt: such an upload may have created a video on the channel, so it is neither targeted nor deleted. A result whose publish outcome is unknown or cancelled is neither targeted nor deleted either, for the same reason: the provider may already hold the publication. The durable reasons live in post_retry_block_reason, so that every gate asks them the same way.';

COMMENT ON FUNCTION public.request_immediate_publish(uuid, uuid) IS NULL;

COMMENT ON FUNCTION public.posts_drop_request_on_reschedule() IS NULL;

COMMENT ON FUNCTION public.publish_request_is_retry(timestamptz, jsonb) IS NULL;

COMMENT ON FUNCTION public.claim_post_action_processing(uuid, uuid, uuid, uuid[]) IS
  'Moves a post into processing for an agent action that holds its live lease, when every destination it names is still safe to publish to. The decision is made under the lock of the post, so a destination that became unsafe after the caller read its results refuses the publish instead of publishing it twice. A refusal changes nothing.';

-- ---------------------------------------------------------------------------
-- 9. The two settings rows
-- ---------------------------------------------------------------------------
DELETE FROM public.app_settings WHERE key = 'post_quota_rollout';
DELETE FROM public.app_settings WHERE key = 'tiktok_daily_post_cap';

-- ---------------------------------------------------------------------------
-- 10. The check of the down script: the objects of PR 1 are gone
-- ---------------------------------------------------------------------------
DO $check$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(t, ', ') INTO v_left
    FROM (
      SELECT 'trigger ' || tgname AS t
        FROM pg_trigger
       WHERE tgrelid = 'public.posts'::regclass
         AND tgname IN ('trg_posts_a_guard_public_write', 'trg_zzz_posts_compute_reservation',
                        'trg_posts_admit_insert', 'trg_posts_admit_update')
      UNION ALL
      SELECT 'column ' || attname
        FROM pg_attribute
       WHERE attrelid = 'public.posts'::regclass
         AND attname IN ('reservation_at', 'tiktok_reserved_account_ids',
                         'retry_request_at', 'reservation_rule_version')
         AND NOT attisdropped
      UNION ALL
      SELECT 'function ' || p.proname
        FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('post_quota_mode', 'post_public_guard_enabled',
                            'post_tiktok_daily_cap_setting', 'post_quota_timezone',
                            'post_tiktok_targets', 'post_plan_name',
                            'post_legacy_reservation', 'post_quota_usage',
                            'post_quota_usage_creation_date', 'post_tiktok_daily_usage',
                            'post_quota_next_local_midnight', 'post_quota_check_service',
                            'post_quota_check_self', 'post_quota_status',
                            'admin_post_quota_usage', 'post_admit_retry_targets',
                            'post_repair_reservation', 'claim_post_processing',
                            'posts_guard_public_write', 'posts_compute_reservation',
                            'posts_admit_reservations')
      UNION ALL
      SELECT 'table post_tiktok_retry_additions'
        FROM pg_class c
       WHERE c.relname = 'post_tiktok_retry_additions'
         AND c.relnamespace = 'public'::regnamespace
      UNION ALL
      SELECT 'index idx_posts_user_reservation'
        FROM pg_class c
       WHERE c.relname = 'idx_posts_user_reservation'
         AND c.relnamespace = 'public'::regnamespace
    ) s;

  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'the down script left objects behind: %', v_left;
  END IF;

  RAISE NOTICE 'the down script removed every object of PR 1';
END
$check$;
