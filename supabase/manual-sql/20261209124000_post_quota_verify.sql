-- ============================================================================
-- Post quota by publish date -- the VERIFICATION of PR 1 (production step 4
-- of 5).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 4.7, step 4.
--
-- Purpose: assert that the three steps before it did what they were meant to
--          do, and record what PR 3b needs to know before it may enable
--          anything.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: nothing to roll back; the script only reads.
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- WHY THIS IS A SCRIPT AND NOT A MIGRATION
--   A migration is applied in the same batch as the schema step, so it cannot
--   observe the backfill or the concurrent index build, which come after it.
--   The schema-time assertions therefore live in the migration
--   20261209110000_post_quota_reservation_verify.sql, and the state-time
--   assertions live here. This split is the resolution of Appendix A
--   r4805463468.
--
-- WHAT IT ASSERTS
--   1. the index exists, is valid and ready, and is the expected one;
--   2. no row is left unclassified;
--   3. the count of the busiest user is an index scan, and the plan of that
--      count is recorded with EXPLAIN (ANALYZE, BUFFERS).
--
-- WHAT IT RECORDS
--   The unproven-target inventory: the TikTok rows whose original targets
--   could not be recovered from row-linked evidence. Their
--   tiktok_reserved_account_ids is NULL, which is not "no targets" but "the
--   targets are not known". PR 3b may not enable anything while this
--   inventory is not empty, unless an approved settlement policy has settled
--   the rows (section 4.7, the settlement exception of section 4.4 a).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The index
-- ---------------------------------------------------------------------------
DO $index$
DECLARE
  v_def   text;
  v_valid boolean;
  v_ready boolean;
BEGIN
  SELECT pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready
    INTO v_def, v_valid, v_ready
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relname = 'idx_posts_user_reservation'
     AND n.nspname = 'public';

  IF v_def IS NULL THEN
    RAISE EXCEPTION 'post-quota verification: idx_posts_user_reservation is missing';
  END IF;

  IF NOT (v_valid AND v_ready) THEN
    RAISE EXCEPTION 'post-quota verification: idx_posts_user_reservation is not valid (valid %, ready %)',
      v_valid, v_ready;
  END IF;

  IF v_def NOT LIKE '%(user_id, reservation_at)%'
     OR v_def NOT LIKE '%reservation_at IS NOT NULL%'
     OR v_def NOT LIKE '%status IS DISTINCT FROM%failed%' THEN
    RAISE EXCEPTION 'post-quota verification: unexpected index definition: %', v_def;
  END IF;
END
$index$;

-- ---------------------------------------------------------------------------
-- 2. Every row is classified
-- ---------------------------------------------------------------------------
DO $classified$
DECLARE
  v_left integer;
BEGIN
  SELECT count(*) INTO v_left
    FROM public.posts
   WHERE reservation_rule_version IS NULL;

  IF v_left > 0 THEN
    RAISE EXCEPTION 'post-quota verification: % rows are still unclassified', v_left;
  END IF;
END
$classified$;

-- ---------------------------------------------------------------------------
-- 3. The count of the busiest user is an index scan, and the plan is kept
-- ---------------------------------------------------------------------------
-- The plan is really produced and really executed: the string of the query is
-- not printed, the plan of the server is. The second run switches the
-- sequential scan off, because on a table that holds a handful of rows the
-- planner prefers a sequential scan and the index would never be exercised.
DO $explain$
DECLARE
  v_user uuid;
  v_day  date;
  v_tz   text;
  v_plan text;
  v_forced_plan text;
  v_line text;
  v_query text;
BEGIN
  v_tz := 'UTC';

  SELECT p.user_id INTO v_user
    FROM public.posts p
   GROUP BY p.user_id
   ORDER BY count(*) DESC
   LIMIT 1;

  IF v_user IS NULL THEN
    -- No post at all: the count is planned against a user that has none, so
    -- the index is exercised even on an empty database.
    v_user := '00000000-0000-0000-0000-000000000000'::uuid;
    v_tz := public.post_quota_timezone(v_user);
    v_day := (now() AT TIME ZONE v_tz)::date;
    RAISE NOTICE 'post-quota verification: no posts, the plan is taken against an empty user';
  ELSE
    v_tz := public.post_quota_timezone(v_user);
    v_day := (now() AT TIME ZONE v_tz)::date;
  END IF;

  -- The same shape as the count of §4.6, with the coarse bounds of §4.6.
  v_query := format(
    'SELECT count(*) FROM public.posts WHERE user_id = %L::uuid AND reservation_at IS NOT NULL AND status IS DISTINCT FROM ''failed'' AND reservation_at >= %L::timestamptz AND reservation_at < %L::timestamptz AND (reservation_at AT TIME ZONE %L)::date = %L::date',
    v_user::text,
    ((v_day::timestamp AT TIME ZONE 'UTC') - interval '15 hours')::text,
    (((v_day + 1)::timestamp AT TIME ZONE 'UTC') + interval '15 hours')::text,
    v_tz,
    v_day::text);

  -- The plan of the count, kept as a record of the run.
  FOR v_line IN EXECUTE format('EXPLAIN (ANALYZE, BUFFERS) %s', v_query) LOOP
    v_plan := coalesce(v_plan, '') || v_line || E'\n';
  END LOOP;

  RAISE NOTICE 'post-quota verification: the count of the busiest user (%) is planned by:', v_user;
  RAISE NOTICE '%', v_plan;

  -- The same plan with the sequential scan switched off. This is the proof
  -- that the index is the one the count walks on.
  SET LOCAL enable_seqscan = off;

  FOR v_line IN EXECUTE format('EXPLAIN (ANALYZE, BUFFERS) %s', v_query) LOOP
    v_forced_plan := coalesce(v_forced_plan, '') || v_line || E'\n';
  END LOOP;

  RAISE NOTICE 'post-quota verification: the plan with the sequential scan switched off:';
  RAISE NOTICE '%', v_forced_plan;

  IF v_forced_plan NOT LIKE '%idx_posts_user_reservation%' THEN
    RAISE EXCEPTION 'post-quota verification: the count of the busiest user does not walk on idx_posts_user_reservation: %', v_forced_plan;
  END IF;
END
$explain$;

-- ---------------------------------------------------------------------------
-- 4. The unproven-target inventory, for PR 3b
-- ---------------------------------------------------------------------------
DO $inventory$
DECLARE
  v_rows integer;
  v_blocking integer;
BEGIN
  SELECT count(*) INTO v_rows
    FROM public.posts p
   WHERE p.tiktok_reserved_account_ids IS NULL
     AND 'tiktok' = ANY (COALESCE(p.platforms, ARRAY[]::text[]));

  RAISE NOTICE 'post-quota verification: % TikTok rows have unproven targets. PR 3b may not enable anything while this inventory is not empty.', v_rows;

  -- The blocking subset: the rows PR 3b would touch the moment it enables
  -- anything. A row that is being published, that is a queued retry, or that
  -- was reserved in the last two days is settled by the code of PR 3b itself
  -- and must be settled before the rollout, not after it.
  SELECT count(*) INTO v_blocking
    FROM public.posts p
   WHERE p.tiktok_reserved_account_ids IS NULL
     AND 'tiktok' = ANY (COALESCE(p.platforms, ARRAY[]::text[]))
     AND (p.status = 'processing'
          OR public.publish_request_is_retry(p)
          OR p.reservation_at >= now() - interval '2 days');

  RAISE NOTICE 'post-quota verification: % of those rows are in the enabling scope of PR 3b (being published, a queued retry, or reserved in the last two days).', v_blocking;

  IF v_rows > 0 THEN
    RAISE NOTICE 'post-quota verification: the rows are listed by id, so the settlement can find them:';
    RAISE NOTICE '%',
      (SELECT string_agg(p.id::text
                         || ' (status ' || COALESCE(p.status, 'NULL')
                         || ', source ' || COALESCE(p.source, 'NULL')
                         || ', reservation_at ' || COALESCE(p.reservation_at::text, 'NULL') || ')',
                         E'\n  ' ORDER BY p.id)
         FROM public.posts p
        WHERE p.tiktok_reserved_account_ids IS NULL
          AND 'tiktok' = ANY (COALESCE(p.platforms, ARRAY[]::text[])));
  END IF;
END
$inventory$;
