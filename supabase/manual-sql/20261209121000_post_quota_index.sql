-- ============================================================================
-- Post quota by publish date -- the INDEX of PR 1 (production step 3 of 5).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 4.7, step 3, and section 4.5 (the count of a bucket).
--
-- Purpose: build the index the counting predicate of the plan quota uses, so
--          the count of a bucket is an index scan and not a table scan.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS public.idx_posts_user_reservation.
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- THE INDEX
--   (user_id, reservation_at) WHERE reservation_at IS NOT NULL AND
--   status IS DISTINCT FROM 'failed'
--
--   The predicate is the counting predicate of the plan quota: a row counts
--   while it holds a reservation and has not failed. The index therefore
--   holds exactly the rows that are counted, and the count of a bucket for
--   one user is a range scan of it.
--
-- WHY IT IS BUILT HERE AND NOT IN A MIGRATION
--   CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and the
--   migration runner applies a file in one. It is built after the backfill,
--   so it is built once over the final values.
--
-- WHY IT IS NOT SKIPPED BY IF NOT EXISTS ALONE
--   A build that fails leaves an index that exists but is not valid. IF NOT
--   EXISTS would skip it and the count would keep scanning the table. The
--   invalid leftover is therefore dropped first -- with DROP INDEX
--   CONCURRENTLY, which cannot run inside a transaction either -- and the
--   index is built again.
-- ============================================================================

-- The invalid leftover of a failed build, dropped outside a transaction.
SELECT 'DROP INDEX CONCURRENTLY IF EXISTS public.idx_posts_user_reservation;'
 WHERE EXISTS (
   SELECT 1
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'idx_posts_user_reservation'
      AND n.nspname = 'public'
      AND (NOT i.indisvalid OR NOT i.indisready))
\gexec

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_user_reservation
  ON public.posts (user_id, reservation_at)
  WHERE reservation_at IS NOT NULL AND status IS DISTINCT FROM 'failed';

-- ---------------------------------------------------------------------------
-- The check of the index: it exists, it is valid, and it is the expected one.
-- ---------------------------------------------------------------------------
DO $check$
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
    RAISE EXCEPTION 'post-quota index: idx_posts_user_reservation is missing';
  END IF;

  IF NOT (v_valid AND v_ready) THEN
    RAISE EXCEPTION 'post-quota index: idx_posts_user_reservation is not valid (valid %, ready %)',
      v_valid, v_ready;
  END IF;

  IF v_def NOT LIKE '%(user_id, reservation_at)%'
     OR v_def NOT LIKE '%reservation_at IS NOT NULL%'
     OR v_def NOT LIKE '%status IS DISTINCT FROM%failed%' THEN
    RAISE EXCEPTION 'post-quota index: unexpected definition: %', v_def;
  END IF;

  RAISE NOTICE 'post-quota index: idx_posts_user_reservation is valid -- %', v_def;
END
$check$;
