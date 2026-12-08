-- ============================================================================
-- Post quota by publish date -- the BACKFILL of PR 1 (production step 2 of 5).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 4.7, step 2.
--
-- Purpose: give every row of public.posts the server-owned reservation that
--          the compute trigger would have given it, using the backfill
--          classification (post_legacy_reservation), so the reservation of a
--          legacy row and the reservation of a freshly written row agree.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: none. The backfill only fills columns that PR 1 added, and the
--          down script drops them. An interrupted run is simply started
--          again: the batch loop skips the rows that are already classified.
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- HOW IT WORKS
--   Each batch is its own transaction over about 1,000 rows, chosen by id
--   keyset with `reservation_rule_version IS NULL ... FOR UPDATE SKIP
--   LOCKED`. The only statement of a batch is a touch:
--
--     UPDATE posts SET reservation_rule_version = NULL
--      WHERE id = ANY(batch) AND reservation_rule_version IS NULL;
--
--   The compute trigger sees a row it has never computed, classifies it with
--   post_legacy_reservation and sets the version. The version condition is
--   evaluated again under the row lock, so a row that a customer write
--   computed in the meantime is skipped, and the backfill can never
--   overwrite a newer state.
--
--   The touches emit realtime UPDATE events for posts. Run the batches
--   off-peak and pace them: the procedure commits after every batch, so the
--   row locks are released and the work is resumable.
--
-- NOTE ON THE CREATION DATE
--   A row whose created_at is NULL is given one by the same classification
--   (a terminal row takes COALESCE(posted_at, '2000-01-01'), an open row
--   takes the time of the backfill), because the NOT VALID check of PR 1
--   (posts_created_at_not_null) is enforced on every new and updated row.
--   The trigger writes it back, so the row leaves the write with a date.
-- ============================================================================

SET lock_timeout = '10s';

CREATE OR REPLACE PROCEDURE public.post_quota_backfill_batch(p_batch_size integer DEFAULT 1000)
LANGUAGE plpgsql
AS $proc$
DECLARE
  v_batch uuid[];
  v_rows  integer := 0;
  v_total integer := 0;
  v_batches integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 5000 THEN
    RAISE EXCEPTION 'post_quota_backfill_batch: the batch size must be between 1 and 5000';
  END IF;

  LOOP
    -- The keyset: the lowest ids that are still unclassified, without
    -- waiting for a row another run is holding.
    SELECT array_agg(s.id) INTO v_batch
      FROM (
        SELECT p.id
          FROM public.posts p
         WHERE p.reservation_rule_version IS NULL
         ORDER BY p.id
         LIMIT p_batch_size
           FOR UPDATE SKIP LOCKED
      ) s;

    EXIT WHEN v_batch IS NULL;

    -- The touch. The trigger does the work.
    UPDATE public.posts p
       SET reservation_rule_version = NULL
     WHERE p.id = ANY (v_batch)
       AND p.reservation_rule_version IS NULL;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_total := v_total + v_rows;
    v_batches := v_batches + 1;

    -- The batch is durable and its row locks are released here.
    COMMIT;

    IF v_batches % 10 = 0 THEN
      RAISE NOTICE 'post-quota backfill: % rows in % batches', v_total, v_batches;
    END IF;
  END LOOP;

  RAISE NOTICE 'post-quota backfill: % rows classified in % batches', v_total, v_batches;
END
$proc$;

CALL public.post_quota_backfill_batch(1000);

DROP PROCEDURE public.post_quota_backfill_batch(integer);

-- ---------------------------------------------------------------------------
-- The check of the backfill: every row is classified.
-- ---------------------------------------------------------------------------
DO $check$
DECLARE
  v_left integer;
  v_dated integer;
BEGIN
  SELECT count(*) INTO v_left
    FROM public.posts
   WHERE reservation_rule_version IS NULL;

  IF v_left > 0 THEN
    RAISE EXCEPTION 'post-quota backfill: % rows are still unclassified', v_left;
  END IF;

  -- Every row has a creation date now, which is what the NOT VALID check
  -- needs before it can be validated.
  SELECT count(*) INTO v_dated
    FROM public.posts
   WHERE created_at IS NULL;

  IF v_dated > 0 THEN
    RAISE EXCEPTION 'post-quota backfill: % rows still have no creation date', v_dated;
  END IF;

  RAISE NOTICE 'post-quota backfill: every row is classified and dated';
END
$check$;
