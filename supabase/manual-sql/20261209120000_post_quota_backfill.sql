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
-- THE KEYSET AND THE CLEANUP PASS
--   The batches walk the table by id (`id > v_last_id`), so a row is never
--   read twice and the run does not restart from the beginning of the table
--   after every batch. A row that another transaction held when its batch
--   was read was SKIPPED, and the keyset never comes back to it. The cleanup
--   pass at the end waits for those rows instead of skipping them: the wait
--   is bounded by the lock timeout of the session (ten seconds), and a row
--   that stays locked is left for the next run rather than failing the
--   operator run.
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
  v_passes integer := 0;
  v_last_id uuid := NULL;
  v_left integer := 0;
  v_locked boolean := false;
  v_clean_rows integer := 0;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 5000 THEN
    RAISE EXCEPTION 'post_quota_backfill_batch: the batch size must be between 1 and 5000';
  END IF;

  LOOP
    -- The keyset: the rows after the last one of the previous batch, so a
    -- batch is never read twice, without waiting for a row another run is
    -- holding.
    -- The batch is aggregated in id order, so the array is the deterministic
    -- keyset of the batch and not the order the rows happened to come back in.
    SELECT array_agg(s.id ORDER BY s.id) INTO v_batch
      FROM (
        SELECT p.id
          FROM public.posts p
         WHERE p.reservation_rule_version IS NULL
           AND (v_last_id IS NULL OR p.id > v_last_id)
         ORDER BY p.id
         LIMIT p_batch_size
           FOR UPDATE SKIP LOCKED
      ) s;

    EXIT WHEN v_batch IS NULL;

    -- The last id of the batch. PostgreSQL has no max(uuid) aggregate, so the
    -- greatest id of the batch is the first row of the descending order.
    v_last_id := (SELECT t.id FROM unnest(v_batch) AS t(id) ORDER BY t.id DESC LIMIT 1);

    -- The touch. The trigger does the work.
    UPDATE public.posts p
       SET reservation_rule_version = NULL
     WHERE p.id = ANY (v_batch)
       AND p.reservation_rule_version IS NULL;

    -- The count of the CLASSIFIED rows. The statement above touches a row
    -- even when the trigger leaves it unclassified, so the row count of the
    -- statement would claim work that was not done.
    SELECT count(*) INTO v_rows
      FROM public.posts p
     WHERE p.id = ANY (v_batch)
       AND p.reservation_rule_version IS NOT NULL;

    v_total := v_total + v_rows;
    v_batches := v_batches + 1;

    -- The batch is durable and its row locks are released here.
    COMMIT;

    IF v_batches % 10 = 0 THEN
      RAISE NOTICE 'post-quota backfill: % rows in % batches', v_total, v_batches;
    END IF;
  END LOOP;

  RAISE NOTICE 'post-quota backfill: % rows classified in % batches', v_total, v_batches;

  -- ---------------------------------------------------------------------------
  -- THE CLEANUP PASS
  --
  -- A row that was locked when its batch was read was skipped, and the keyset
  -- never comes back to it. This pass waits for those rows instead of
  -- skipping them, so a transient lock does not leave a row unclassified and
  -- does not fail the operator run. The wait is bounded by the lock timeout
  -- of the session, and the number of passes is bounded as well, so a table
  -- that is permanently locked cannot spin here for ever.
  -- ---------------------------------------------------------------------------
  SELECT count(*) INTO v_left
    FROM public.posts
   WHERE reservation_rule_version IS NULL;

  WHILE v_left > 0 AND v_passes < 1000 LOOP
    v_passes := v_passes + 1;
    v_clean_rows := 0;
    v_locked := false;

    -- The lock and the touch are ONE statement, inside a block with its own
    -- handler: a transaction cannot be ended inside such a block, so the
    -- commit is outside it. The rows are locked by the CTE and the same
    -- statement touches them, so a row another transaction holds is never
    -- touched half-way and never left behind.
    BEGIN
      WITH locked AS (
        SELECT p.id
          FROM public.posts p
         WHERE p.reservation_rule_version IS NULL
         ORDER BY p.id
         LIMIT p_batch_size
           FOR UPDATE
      )
      UPDATE public.posts p
         SET reservation_rule_version = NULL
        FROM locked
       WHERE p.id = locked.id
         AND p.reservation_rule_version IS NULL;
      GET DIAGNOSTICS v_clean_rows = ROW_COUNT;
    EXCEPTION WHEN lock_not_available THEN
      v_locked := true;
      RAISE NOTICE 'post-quota backfill: a row is locked; the cleanup pass stops here';
    END;

    COMMIT;

    -- The pass is over when a row is locked, or when the pass cleaned
    -- nothing: both leave the loop after the commit above.
    EXIT WHEN v_locked;

    IF v_clean_rows = 0 THEN
      EXIT;
    END IF;

    SELECT count(*) INTO v_left
      FROM public.posts
     WHERE reservation_rule_version IS NULL;
  END LOOP;

  IF v_left > 0 THEN
    RAISE NOTICE 'post-quota backfill: % rows are still unclassified after % cleanup passes', v_left, v_passes;
  END IF;
END
$proc$;

-- WHY the revoke is here and not at the end: the procedure is created with the
-- privileges of the owner, so every role may run it until the revoke lands.
-- The window between the creation and the revoke is the window in which a
-- caller could run a backfill of its own.
REVOKE ALL ON PROCEDURE public.post_quota_backfill_batch(integer) FROM PUBLIC, anon, authenticated;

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
