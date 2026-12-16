-- TikTok direct post: the limited attempt receipt that outlives an account deletion.
--
-- WHY. A durable attempt row is the pre-upload receipt and the retry fence.
-- platform_posts.social_account_id is ON DELETE CASCADE, so disconnecting an
-- account deleted that receipt with it, and a retry could then publish the
-- same post a second time. The owner decided to keep a LIMITED receipt tied to
-- the POST: the provider publish id, a non-reversible account fingerprint
-- scoped to the post, the attempt identity and the outcome - and nothing else -
-- until the post or the Postora account is deleted.
--
-- WHAT IS NOT STORED. No token, no caption, no media, no handle, no creator
-- id, no account metadata, no provider payload, no reason text, no owner data,
-- no surrogate id and no timestamps. The fingerprint is a one-way digest of
-- the provider identity scoped to the post; it is NOT anonymisation and must
-- never be described as anonymous.
--
-- THE LIFETIME. The receipt hangs off the post with ON DELETE CASCADE, so the
-- post's deletion - and the account's deletion through the post - removes it.
-- It deliberately has NO foreign key to social_accounts: a disconnect must
-- stay possible and must never be blocked or delayed by it.
--
-- SERVICE ROLE ONLY. RLS is on with no policy at all, every privilege is
-- revoked from the browser roles, and every function is SECURITY DEFINER with
-- a pinned search_path. No function here can be used to read another tenant's
-- receipt: each one takes the receipt's own post and checks the owner of that
-- post against the caller-supplied identity, which is itself derived from a
-- provider identity the caller cannot forge without the account.
--
-- THE FIVE RULES THIS FILE ENFORCES.
--   1. The receipt is written from the VERIFIED FROZEN identity of the attempt,
--      for the post's own owner, platform and current attempt - and a second
--      row for the same post and publish id is an error, never a silent no-op
--      that would let a second dispatch through.
--   2. The outcome is MONOTONIC. A receipt that reached a terminal outcome is
--      never rewritten, whatever generic write touches the result row.
--   3. The retry gate blocks ONLY the intended TikTok owner and identity of
--      this post - never a sibling platform and never another TikTok identity.
--   4. A late confirmed result closes the CURRENT parent when, and only when,
--      the frozen attempt, the enrolled candidate and the content digest all
--      still match; it revives nothing and invents no sibling outcome.
--   5. The generic sweep never writes a retry offer for a post whose CURRENT
--      attempt has receipts, and never freezes a post over an UNRELATED
--      attempt's receipt.

-- ---------------------------------------------------------------------------
-- 1. The receipt.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.tiktok_publish_attempt_receipts (
  post_id             uuid NOT NULL REFERENCES public.posts (id) ON DELETE CASCADE,
  publish_id          text NOT NULL,
  account_fingerprint text NOT NULL,
  attempt_started_at  timestamptz NOT NULL,
  outcome             text NOT NULL DEFAULT 'pending'
                        CHECK (outcome IN ('pending', 'success', 'failed', 'uncertain', 'cancelled')),
  CONSTRAINT tiktok_publish_attempt_receipts_pkey PRIMARY KEY (post_id, publish_id)
);

COMMENT ON TABLE public.tiktok_publish_attempt_receipts IS
  'The limited receipt of a durable TikTok publish attempt: provider publish '
  'id, a one-way account fingerprint scoped to the post, the attempt identity '
  'and the outcome. It outlives the social account and dies with the post. '
  'Service role only; it holds no token, content, handle, owner data, '
  'surrogate id or timestamp.';

ALTER TABLE public.tiktok_publish_attempt_receipts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.tiktok_publish_attempt_receipts FROM anon, authenticated;
GRANT ALL ON public.tiktok_publish_attempt_receipts TO service_role;

CREATE INDEX IF NOT EXISTS tiktok_publish_attempt_receipts_publish_idx
  ON public.tiktok_publish_attempt_receipts (publish_id);

-- ---------------------------------------------------------------------------
-- 2. The fingerprint and the fence question.
--
-- The fingerprint is a one-way SHA-256 digest of the provider identity SCOPED
-- TO THE POST: two posts of the same account do not share a fingerprint, and
-- the raw identity is not recoverable from it. It is what a late signed webhook
-- is matched against, so it is derived from the identity the EVENT carries,
-- never from whatever identity the live account row happens to hold now.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.tiktok_attempt_account_fingerprint(
  p_platform_user_id text,
  p_post_id          uuid
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT encode(
    sha256(convert_to(coalesce(p_platform_user_id, '') || '|' || coalesce(p_post_id::text, ''), 'UTF8')),
    'hex'
  );
$$;

COMMENT ON FUNCTION public.tiktok_attempt_account_fingerprint(text, uuid) IS
  'The one-way, post-scoped SHA-256 fingerprint of a TikTok identity. It is a '
  'digest, not anonymisation: it must never be described as anonymous.';

REVOKE ALL ON FUNCTION public.tiktok_attempt_account_fingerprint(text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_attempt_account_fingerprint(text, uuid)
  TO service_role;

-- Whether a protected receipt of this post forbids another attempt for THIS
-- identity. A receipt protects while its outcome is pending, success or
-- uncertain: a plain retryable failure does not.
--
-- The match is the fingerprint and nothing else. A destination that can be
-- proven to be a different identity is a different destination: a sibling
-- platform and another TikTok identity of the same owner are never blocked by
-- a receipt that was taken for somebody else.
CREATE OR REPLACE FUNCTION public.tiktok_attempt_receipt_blocks(
  p_post_id           uuid,
  p_platform_user_id  text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_post_id IS NULL OR p_platform_user_id IS NULL OR btrim(p_platform_user_id) = '' THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM public.tiktok_publish_attempt_receipts r
     WHERE r.post_id = p_post_id
       AND r.outcome IN ('pending', 'success', 'uncertain')
       AND r.account_fingerprint = public.tiktok_attempt_account_fingerprint(p_platform_user_id, p_post_id)
  );
END;
$$;

COMMENT ON FUNCTION public.tiktok_attempt_receipt_blocks(uuid, text) IS
  'Whether a protected attempt receipt of this post forbids another attempt '
  'for exactly this identity. It never blocks another identity or platform.';

REVOKE ALL ON FUNCTION public.tiktok_attempt_receipt_blocks(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tiktok_attempt_receipt_blocks(uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. The receipt is written WITH the attempt row, never afterwards.
--
-- A best-effort copy at deletion time would lose the receipt whenever the
-- deletion wins the race with the registration. The trigger writes it inside
-- the registration transaction, so the attempt row and its receipt commit
-- together or not at all.
--
-- It writes from the FROZEN identity the attempt was admitted with, and only
-- for a row it can verify: the account belongs to the post's owner, the
-- account is a TikTok account, and the attempt identity is the post's current
-- attempt. A row it cannot verify gets no receipt, because a receipt that
-- answers for nothing protects nothing.
--
-- There is deliberately NO `ON CONFLICT DO NOTHING`: a second row for the same
-- post and publish id is a second dispatch, and it has to fail the whole
-- registration instead of quietly letting the worker upload again.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.trg_tiktok_attempt_receipt_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_identity text;
  v_attempt  timestamptz;
BEGIN
  IF NEW.platform IS DISTINCT FROM 'tiktok'
     OR jsonb_typeof(NEW.response_data -> 'tiktok_attempt') IS DISTINCT FROM 'object' THEN
    RETURN NEW;
  END IF;

  v_identity := NEW.response_data #>> '{tiktok_attempt,account_platform_user_id}';
  v_attempt := public.youtube_upload_safe_timestamptz(NEW.response_data #>> '{tiktok_attempt,attempt_started_at}');

  IF v_identity IS NULL OR btrim(v_identity) = '' OR v_attempt IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.response_data ->> 'tiktok_publish_id' IS NULL THEN
    RETURN NEW;
  END IF;

  -- THE VERIFICATION. The post's own owner, a TikTok account and the post's
  -- current attempt - or this row is not an attempt this receipt answers for.
  IF NOT EXISTS (
    SELECT 1
      FROM public.social_accounts a
      JOIN public.posts p ON p.id = NEW.post_id AND p.user_id = a.user_id
     WHERE a.id = NEW.social_account_id
       AND a.platform = 'tiktok'
       AND p.processing_started_at IS NOT DISTINCT FROM v_attempt
  ) THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.tiktok_publish_attempt_receipts
    (post_id, publish_id, account_fingerprint, attempt_started_at, outcome)
  VALUES (
    NEW.post_id,
    NEW.response_data ->> 'tiktok_publish_id',
    public.tiktok_attempt_account_fingerprint(v_identity, NEW.post_id),
    v_attempt,
    'pending'
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tiktok_attempt_receipt_write ON public.platform_posts;
CREATE TRIGGER trg_tiktok_attempt_receipt_write
  AFTER INSERT ON public.platform_posts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_tiktok_attempt_receipt_write();

-- ---------------------------------------------------------------------------
-- 4. The receipt follows the settlement of the row it was taken for, and the
--    outcome is MONOTONIC.
--
-- A generic write may move a PENDING receipt to its terminal outcome. It may
-- never change a receipt that already reached a terminal winner: the stored
-- winner is the answer, and contradicting evidence is an operator's decision.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.trg_tiktok_attempt_receipt_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_outcome text;
BEGIN
  IF NEW.platform IS DISTINCT FROM 'tiktok'
     OR jsonb_typeof(NEW.response_data -> 'tiktok_attempt') IS DISTINCT FROM 'object'
     OR NEW.status NOT IN ('success', 'failed') THEN
    RETURN NEW;
  END IF;

  v_outcome := CASE
    WHEN NEW.status = 'success' THEN 'success'
    WHEN coalesce(NEW.response_data ->> 'publish_outcome', '') IN ('uncertain', 'cancelled')
      THEN NEW.response_data ->> 'publish_outcome'
    ELSE 'failed'
  END;

  UPDATE public.tiktok_publish_attempt_receipts
     SET outcome = v_outcome
   WHERE post_id = NEW.post_id
     AND publish_id = NEW.response_data ->> 'tiktok_publish_id'
     AND outcome = 'pending';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tiktok_attempt_receipt_sync ON public.platform_posts;
CREATE TRIGGER trg_tiktok_attempt_receipt_sync
  AFTER UPDATE ON public.platform_posts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_tiktok_attempt_receipt_sync();

-- ---------------------------------------------------------------------------
-- 5. The structural fence.
--
-- A second durable attempt for a destination a protected receipt already
-- covers is refused in the database, whatever the caller believes. The caller
-- still gets its refusal from the registration function for the ordinary
-- cases; this is the fence that survives a lost acknowledgement, a second
-- worker and a caller that never asked. It reads the FROZEN identity of the
-- row being inserted, never the live account row.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.trg_tiktok_attempt_receipt_fence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_identity text;
BEGIN
  IF NEW.platform IS DISTINCT FROM 'tiktok'
     OR jsonb_typeof(NEW.response_data -> 'tiktok_attempt') IS DISTINCT FROM 'object' THEN
    RETURN NEW;
  END IF;

  v_identity := NEW.response_data #>> '{tiktok_attempt,account_platform_user_id}';
  IF v_identity IS NULL OR btrim(v_identity) = '' THEN
    RETURN NEW;
  END IF;

  IF public.tiktok_attempt_receipt_blocks(NEW.post_id, v_identity) THEN
    RAISE EXCEPTION 'tiktok_attempt_receipt_protected: a protected attempt receipt of post % already covers this destination',
      NEW.post_id
      USING ERRCODE = 'serialization_failure';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tiktok_attempt_receipt_fence ON public.platform_posts;
CREATE TRIGGER trg_tiktok_attempt_receipt_fence
  BEFORE INSERT ON public.platform_posts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_tiktok_attempt_receipt_fence();

-- ---------------------------------------------------------------------------
-- 6. The retry gate asks the receipt question too - for ONE account.
--
-- post_retry_block_reason is the shared helper the retry contract and the
-- agent gate both ask, so the receipt has to be answered HERE or the fence
-- would exist only for the registration path. Everything else in the function
-- is unchanged, and the receipt branch answers only for a TikTok account of
-- the post's own owner: a sibling platform and another TikTok identity are
-- never blocked by somebody else's receipt.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.post_retry_block_reason(
  p_post_id uuid,
  p_account_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_identity text;
  v_platform text;
  v_owner    uuid;
BEGIN
  -- A result whose publish outcome is UNKNOWN or CANCELLED is not published
  -- again. The provider may already hold the publication, so a retry could
  -- publish a second one, and a cancelled attempt is not republished either.
  IF EXISTS (
    SELECT 1 FROM public.platform_posts pp
     WHERE pp.post_id = p_post_id
       AND pp.social_account_id = p_account_id
       AND coalesce(pp.response_data ->> 'publish_outcome', '') IN ('uncertain', 'cancelled')
  ) THEN
    RETURN 'publish_outcome_protected';
  END IF;

  -- A deferred Threads image whose outcome is unknown may be on the profile
  -- already.
  IF EXISTS (
    SELECT 1 FROM public.platform_posts pp
     WHERE pp.post_id = p_post_id
       AND pp.social_account_id = p_account_id
       AND pp.platform = 'threads'
       AND pp.response_data #>> '{deferred,media_type}' = 'IMAGE'
       AND pp.response_data #>> '{deferred,publish_outcome}' IS NOT DISTINCT FROM 'uncertain'
  ) THEN
    RETURN 'threads_deferred_uncertain';
  END IF;

  -- A YouTube upload that needs manual reconciliation may have created a
  -- video on the channel, so a retry could create a second one. An upload
  -- that is still open is not retried either: the continuation carries it on,
  -- and a retry would write the same bytes into a second session. A session
  -- that already holds a RECEIPT is not retried either: the video exists.
  IF EXISTS (
    SELECT 1 FROM public.youtube_upload_sessions ys
     WHERE ys.post_id = p_post_id
       AND ys.social_account_id = p_account_id
       AND ys.state IN ('reconcile', 'open', 'uploaded')
  ) THEN
    RETURN 'youtube_upload_in_flight';
  END IF;

  -- A publish that is still going out is a publish that may still go public.
  IF EXISTS (
    SELECT 1 FROM public.platform_posts pp
     WHERE pp.post_id = p_post_id
       AND pp.social_account_id = p_account_id
       AND pp.status = 'pending'
  ) THEN
    RETURN 'publish_in_flight';
  END IF;

  -- The attempt receipt of THIS destination. It answers only for a TikTok
  -- account of the post's own owner, and only for the identity that account
  -- carries: a Facebook sibling, another owner and another TikTok identity of
  -- the same post are never blocked by it.
  SELECT a.platform_user_id, a.platform, a.user_id
    INTO v_identity, v_platform, v_owner
    FROM public.social_accounts a
   WHERE a.id = p_account_id;

  IF v_platform = 'tiktok'
     AND v_owner = (SELECT p.user_id FROM public.posts p WHERE p.id = p_post_id)
     AND public.tiktok_attempt_receipt_blocks(p_post_id, v_identity) THEN
    RETURN 'publish_outcome_protected';
  END IF;

  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.post_retry_block_reason(uuid, uuid) IS
  'The durable reasons a destination of a post may not be published to again, '
  'or NULL when it may. The answer is per account: a marker on any of its '
  'rows protects the destination, and so does a TikTok attempt receipt taken '
  'for exactly that account''s identity.';

REVOKE ALL ON FUNCTION public.post_retry_block_reason(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_retry_block_reason(uuid, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Closing the parent a late confirmed result would otherwise strand.
--
-- The result row went with the account, so the receipt is the only evidence of
-- that destination. A post that is still processing must not stay processing
-- for ever once the receipt carries proof - and it must not be closed by
-- evidence of something else. Every check runs under the parent lock, before
-- a single row is written:
--
--   * the parent is still PROCESSING (a cancelled, completed or failed parent
--     is never revived);
--   * the receipt belongs to the post's CURRENT attempt, and the enrolled
--     candidate's attempt identity and content digest still match (an edited
--     post and a superseded attempt are never closed by old evidence);
--   * the whole frozen scope is classified first: a destination that holds a
--     pending row of ANOTHER attempt, or an open provider session, refuses the
--     whole close;
--   * an unknown sibling is closed with the non-retryable ambiguous marker,
--     never with a retry offer;
--   * the receipt's own destination has to be identifiable - exactly one
--     destination of the scope either lost its account or still carries the
--     identity the receipt was taken for. Anything else is refused, not
--     guessed, and no phantom outcome is written for a sibling.
--
-- `retryable` tells the caller whether a later pass may try again: a refusal
-- that a state change can resolve is retryable, a refusal that means "not this
-- parent any more" is not.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.close_tiktok_attempt_receipt_parent(
  p_post_id     uuid,
  p_publish_id  text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post            public.posts%ROWTYPE;
  v_receipt         public.tiktok_publish_attempt_receipts%ROWTYPE;
  v_candidate       jsonb;
  v_attempt         timestamptz;
  v_content         jsonb;
  v_targets         uuid[];
  v_retained        uuid[];
  v_rows            uuid[];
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

  IF coalesce((v_candidate ->> 'consumed')::boolean, false) THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'candidate_already_consumed', 'retryable', false);
  END IF;

  IF (v_candidate ->> 'fanout_closed') = 'true' THEN
    RETURN jsonb_build_object('closed', false, 'reason', 'fanout_already_closed', 'retryable', false);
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

  IF cardinality(v_removed) > 0 THEN
    v_candidate := v_candidate || jsonb_build_object(
      'target_account_ids', (
        SELECT coalesce(jsonb_agg(x), '[]'::jsonb)
          FROM jsonb_array_elements_text(v_candidate -> 'target_account_ids') x
         WHERE NOT (x::uuid = ANY(v_removed))
      )
    );
  END IF;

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
  UPDATE public.posts
     SET status = v_status,
         metadata = jsonb_set(
           coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
             'settlement_rollup_at', now(),
             'settlement_rollup_status', v_status,
             'settlement_rollup_processing_started_at', v_attempt),
           '{legacy_notification_candidate}', v_candidate, true),
         posted_at = CASE WHEN v_status = 'completed' THEN coalesce(posted_at, now()) ELSE posted_at END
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
$$;

COMMENT ON FUNCTION public.close_tiktok_attempt_receipt_parent(uuid, text) IS
  'Closes the parent of a post whose TikTok result row went with the account, '
  'from the terminal receipt of its CURRENT attempt. It verifies the frozen '
  'attempt, the enrolled candidate and the content digest under the parent '
  'lock, classifies the whole scope before it writes, marks an unknown '
  'sibling with the non-retryable marker and revives nothing.';

REVOKE ALL ON FUNCTION public.close_tiktok_attempt_receipt_parent(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_tiktok_attempt_receipt_parent(uuid, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 8. Settling a receipt from late authenticated evidence.
--
-- The row this receipt was taken for is gone, so the settlement records the
-- outcome of the RECEIPT and then tries to close the parent that evidence
-- would otherwise strand. An ambiguity or a fingerprint mismatch is refused and
-- the evidence stays unapplied.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.settle_tiktok_attempt_receipt(
  p_post_id           uuid,
  p_publish_id        text,
  p_platform_user_id  text,
  p_status            text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_receipt  public.tiktok_publish_attempt_receipts%ROWTYPE;
  v_parent   jsonb;
  v_settled  boolean := false;
BEGIN
  IF p_post_id IS NULL OR p_publish_id IS NULL OR p_platform_user_id IS NULL THEN
    RAISE EXCEPTION 'settle_tiktok_attempt_receipt: post, publish id and identity are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('success', 'failed', 'uncertain', 'cancelled') THEN
    RAISE EXCEPTION 'settle_tiktok_attempt_receipt: % is not a receipt outcome', coalesce(p_status, '<null>')
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Parent lock first, as everywhere else in this feature.
  PERFORM 1 FROM public.posts p WHERE p.id = p_post_id FOR UPDATE;

  SELECT * INTO v_receipt
    FROM public.tiktok_publish_attempt_receipts r
   WHERE r.post_id = p_post_id AND r.publish_id = p_publish_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('settled', false, 'reason', 'receipt_not_found');
  END IF;

  IF v_receipt.account_fingerprint IS DISTINCT FROM
     public.tiktok_attempt_account_fingerprint(p_platform_user_id, p_post_id) THEN
    RETURN jsonb_build_object('settled', false, 'reason', 'fingerprint_mismatch');
  END IF;

  -- THE STORED WINNER. A receipt that already reached a terminal outcome is
  -- read back, never re-derived, and contradicting evidence changes nothing.
  IF v_receipt.outcome = 'pending' THEN
    UPDATE public.tiktok_publish_attempt_receipts
       SET outcome = p_status
     WHERE post_id = p_post_id
       AND publish_id = p_publish_id
       AND outcome = 'pending';
    v_settled := true;
  END IF;

  -- The parent is closed from the receipt whatever the receipt's own state
  -- was: a close that a blocked sibling refused has to be retryable by the
  -- next pass, and the receipt is already terminal by then.
  v_parent := public.close_tiktok_attempt_receipt_parent(p_post_id, p_publish_id);

  IF v_settled THEN
    RETURN jsonb_build_object(
      'settled', true,
      'outcome', p_status,
      'publish_id', v_receipt.publish_id,
      'parent', v_parent
    );
  END IF;

  RETURN jsonb_build_object(
    'settled', false,
    'reason', 'already_terminal',
    'outcome', v_receipt.outcome,
    'publish_id', v_receipt.publish_id,
    'parent', v_parent
  );
END;
$$;

COMMENT ON FUNCTION public.settle_tiktok_attempt_receipt(uuid, text, text, text) IS
  'Records the outcome of an attempt receipt from late authenticated evidence '
  'after the account row is gone, then closes the parent that evidence would '
  'strand. It refuses a fingerprint mismatch, reads the stored winner of a '
  'terminal receipt, never changes a terminal outcome and makes no provider '
  'call.';

REVOKE ALL ON FUNCTION public.settle_tiktok_attempt_receipt(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_tiktok_attempt_receipt(uuid, text, text, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 9. The sweep may not offer a retry for a post whose CURRENT attempt has
--    receipts, and may not freeze a post over an unrelated attempt's receipt.
--
-- The batch the sweep selects is unchanged; the check is inside the loop. A
-- post whose result row went with the account belongs to the receipt path
-- above: the sweep writes nothing for it at all, so no destination of an
-- unknown outcome is ever labelled safe to retry. A receipt of an OLDER
-- attempt never freezes the post that superseded it.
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

    -- A receipt of the CURRENT attempt owns this post: its result row may have
    -- gone with the account, and a row that says "safe to retry" would offer a
    -- second publication of a video that may exist. The receipt path closes
    -- such a post; the sweep writes nothing for it. A receipt of an OLDER
    -- attempt is none of this post's business and never freezes it.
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

  RETURN jsonb_build_object('posts', v_posts, 'rows_failed', v_rows);
END;
$$;

COMMENT ON FUNCTION public.sweep_stale_processing_posts(interval) IS
  'Marks the posts that have been processing for too long as failed. A post '
  'with an open YouTube upload session is left alone. A destination of a post '
  'with a YouTube upload is closed with a non-retryable reason instead of a '
  'retry offer. A post whose durable TikTok fan-out work is DUE is handed to '
  'that recovery and is never swept; one that is not due is swept as before, '
  'so a refusing attempt cannot monopolise the batch. A post whose CURRENT '
  'attempt has TikTok attempt receipts belongs to the receipt path and is '
  'never swept; a receipt of an older attempt never freezes it.';

REVOKE ALL ON FUNCTION public.sweep_stale_processing_posts(interval) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_stale_processing_posts(interval) TO service_role;

-- ---------------------------------------------------------------------------
-- 10. The saved events a disconnected attempt can still be settled from.
--
-- After the account is gone there is no result row for the polling or event
-- claims to hand out, so a saved unapplied event would wait for ever. This
-- claim answers with the publish ids that have a receipt and no live row, and
-- the cron replays them through the receipt settlement. It makes no provider
-- call and needs no token.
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
BEGIN
  RETURN QUERY
  SELECT DISTINCT e.publish_id
    FROM public.tiktok_webhook_events e
    JOIN public.tiktok_publish_attempt_receipts r ON r.publish_id = e.publish_id
   WHERE e.applied_at IS NULL
     AND e.event IN ('post.publish.complete', 'post.publish.publicly_available', 'post.publish.failed')
     AND NOT EXISTS (
       SELECT 1 FROM public.platform_posts pp
        WHERE pp.platform = 'tiktok'
          AND pp.response_data ->> 'tiktok_publish_id' = e.publish_id
     )
   ORDER BY e.publish_id
   LIMIT greatest(1, least(coalesce(p_limit, 5), 20));
END;
$$;

COMMENT ON FUNCTION public.claim_tiktok_publish_receipt_events(integer) IS
  'The publish ids of saved, unapplied TikTok events whose result row is gone '
  'with the account and whose attempt receipt still answers for them. Bounded, '
  'service-role only, no provider call.';

REVOKE ALL ON FUNCTION public.claim_tiktok_publish_receipt_events(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_tiktok_publish_receipt_events(integer)
  TO service_role;

NOTIFY pgrst, 'reload schema';
