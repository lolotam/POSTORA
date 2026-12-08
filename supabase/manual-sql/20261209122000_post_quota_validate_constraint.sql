-- ============================================================================
-- Post quota by publish date -- the CONSTRAINT VALIDATION of PR 1
-- (production step 5 of 5).
-- Plan: docs/superpowers/plans/2026-12-04-post-quota-by-publish-date.md
--        section 4.7, step 5.
--
-- Purpose: validate posts_created_at_not_null, which PR 1 installed NOT
--          VALID, after the backfill filled the missing creation dates.
-- Type: manual operator script. NOT executed automatically.
-- Rollback: ALTER TABLE public.posts DROP CONSTRAINT posts_created_at_not_null;
-- Reviewed by: the PR 1 review of 2026-12-09 (HEAVY tier).
-- This script is NOT executed automatically.
--
-- WHY IT IS ITS OWN STEP
--   VALIDATE CONSTRAINT takes a SHARE UPDATE EXCLUSIVE lock, which does not
--   block writes, but it does scan the table. It is therefore run on its
--   own, off-peak, and never inside the schema transaction.
--
-- WHY IT IS SAFE TO RE-RUN
--   Validating an already validated constraint is a no-op.
-- ============================================================================

ALTER TABLE public.posts VALIDATE CONSTRAINT posts_created_at_not_null;

-- ---------------------------------------------------------------------------
-- The check of the validation: the constraint is validated.
-- ---------------------------------------------------------------------------
DO $check$
DECLARE
  v_validated boolean;
  v_missing   integer;
BEGIN
  SELECT c.convalidated INTO v_validated
    FROM pg_constraint c
   WHERE c.conrelid = 'public.posts'::regclass
     AND c.conname = 'posts_created_at_not_null';

  IF v_validated IS NULL THEN
    RAISE EXCEPTION 'post-quota validation: the constraint posts_created_at_not_null is missing';
  END IF;

  IF NOT v_validated THEN
    RAISE EXCEPTION 'post-quota validation: the constraint posts_created_at_not_null is still not validated';
  END IF;

  SELECT count(*) INTO v_missing
    FROM public.posts
   WHERE created_at IS NULL;

  IF v_missing > 0 THEN
    RAISE EXCEPTION 'post-quota validation: % rows still have no creation date', v_missing;
  END IF;

  RAISE NOTICE 'post-quota validation: posts_created_at_not_null is validated';
END
$check$;
