-- AI thread message ownership (#435).
--
-- A message must belong to its thread's owner, even for privileged writers.
-- The existing single-column foreign key proves only that the thread exists;
-- RLS proves only that the message user is the caller. This migration adds
-- the named parent key UNIQUE (id, user_id) on ai_threads and replaces the
-- existing thread foreign key, under the same name and cascade, with the
-- composite FOREIGN KEY (thread_id, user_id) REFERENCES ai_threads(id, user_id).
--
-- All existing rows are checked before any schema change. A mismatch, an
-- incompatible definition or a missing expected foreign key refuses the
-- migration without rewriting any row. Reapplying on the migrated state is a
-- no-op apart from the PostgREST reload. RLS, grants, the user_id foreign key
-- and all other keys are left unchanged.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
-- Rollback only from a captured single-column FK baseline. If the FK was already
-- composite, do not reverse it. Stop if the pre-apply catalog is unavailable.
-- In psql set created_parent_key to true only if the captured catalog proves
-- ai_threads_id_user_id_key was absent, otherwise set it to false. Restoring
-- the old FK reopens the prior ownership gap.
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   SET LOCAL statement_timeout = '30s';
--   ALTER TABLE public.ai_thread_messages
--     DROP CONSTRAINT ai_thread_messages_thread_id_fkey;
--   ALTER TABLE public.ai_thread_messages
--     ADD CONSTRAINT ai_thread_messages_thread_id_fkey
--     FOREIGN KEY (thread_id)
--     REFERENCES public.ai_threads (id)
--     ON DELETE CASCADE;
--   \if :created_parent_key
--     ALTER TABLE public.ai_threads DROP CONSTRAINT ai_threads_id_user_id_key;
--   \endif
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $preflight$
DECLARE
  mismatch_count bigint;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.ai_threads'::regclass
      AND conname = 'ai_threads_id_user_id_key'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.ai_threads'::regclass
      AND c.conname = 'ai_threads_id_user_id_key'
      AND c.contype = 'u'
      AND NOT c.condeferrable
      AND NOT c.condeferred
      AND c.conkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_threads'::regclass
            AND a.attname = 'id' AND NOT a.attisdropped),
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_threads'::regclass
            AND a.attname = 'user_id' AND NOT a.attisdropped)
      ]::smallint[]
  ) THEN
    RAISE EXCEPTION 'ai_threads_id_user_id_key exists with an incompatible definition';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.ai_thread_messages'::regclass
      AND conname = 'ai_thread_messages_thread_id_fkey'
  ) THEN
    RAISE EXCEPTION 'ai_thread_messages_thread_id_fkey is missing; expected the single-column thread key or the composite replacement';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.ai_thread_messages'::regclass
      AND c.conname = 'ai_thread_messages_thread_id_fkey'
      AND c.contype = 'f'
      AND NOT c.condeferrable
      AND NOT c.condeferred
      AND c.confrelid = 'public.ai_threads'::regclass
      AND c.confdeltype = 'c'
      AND c.confupdtype = 'a'
      AND c.confmatchtype = 's'
      AND c.conkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_thread_messages'::regclass
            AND a.attname = 'thread_id' AND NOT a.attisdropped)
      ]::smallint[]
      AND c.confkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_threads'::regclass
            AND a.attname = 'id' AND NOT a.attisdropped)
      ]::smallint[]
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.ai_thread_messages'::regclass
      AND c.conname = 'ai_thread_messages_thread_id_fkey'
      AND c.contype = 'f'
      AND NOT c.condeferrable
      AND NOT c.condeferred
      AND c.confrelid = 'public.ai_threads'::regclass
      AND c.confdeltype = 'c'
      AND c.confupdtype = 'a'
      AND c.confmatchtype = 's'
      AND c.conkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_thread_messages'::regclass
            AND a.attname = 'thread_id' AND NOT a.attisdropped),
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_thread_messages'::regclass
            AND a.attname = 'user_id' AND NOT a.attisdropped)
      ]::smallint[]
      AND c.confkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_threads'::regclass
            AND a.attname = 'id' AND NOT a.attisdropped),
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_threads'::regclass
            AND a.attname = 'user_id' AND NOT a.attisdropped)
      ]::smallint[]
  ) THEN
    RAISE EXCEPTION 'ai_thread_messages_thread_id_fkey exists with an incompatible definition';
  END IF;

  SELECT count(*)
  INTO mismatch_count
  FROM public.ai_thread_messages AS m
  LEFT JOIN public.ai_threads AS t
    ON t.id = m.thread_id
   AND t.user_id = m.user_id
  WHERE t.id IS NULL;

  IF mismatch_count > 0 THEN
    RAISE EXCEPTION 'refusing to enforce ai_thread_messages thread ownership: % row(s) do not match an ai_threads owner', mismatch_count;
  END IF;
END
$preflight$;

DO $parent_key$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.ai_threads'::regclass
      AND conname = 'ai_threads_id_user_id_key'
  ) THEN
    ALTER TABLE public.ai_threads
      ADD CONSTRAINT ai_threads_id_user_id_key
      UNIQUE (id, user_id);
  END IF;
END
$parent_key$;

DO $thread_key$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.ai_thread_messages'::regclass
      AND c.conname = 'ai_thread_messages_thread_id_fkey'
      AND c.contype = 'f'
      AND c.confrelid = 'public.ai_threads'::regclass
      AND c.conkey = ARRAY[
        (SELECT a.attnum FROM pg_attribute AS a
          WHERE a.attrelid = 'public.ai_thread_messages'::regclass
            AND a.attname = 'thread_id' AND NOT a.attisdropped)
      ]::smallint[]
  ) THEN
    ALTER TABLE public.ai_thread_messages
      DROP CONSTRAINT ai_thread_messages_thread_id_fkey;
    ALTER TABLE public.ai_thread_messages
      ADD CONSTRAINT ai_thread_messages_thread_id_fkey
      FOREIGN KEY (thread_id, user_id)
      REFERENCES public.ai_threads (id, user_id)
      ON DELETE CASCADE
      NOT VALID;
  END IF;
END
$thread_key$;

DO $validate$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.ai_threads'::regclass
      AND conname = 'ai_threads_id_user_id_key'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.ai_threads
      VALIDATE CONSTRAINT ai_threads_id_user_id_key;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.ai_thread_messages'::regclass
      AND conname = 'ai_thread_messages_thread_id_fkey'
      AND NOT convalidated
  ) THEN
    ALTER TABLE public.ai_thread_messages
      VALIDATE CONSTRAINT ai_thread_messages_thread_id_fkey;
  END IF;
END
$validate$;

NOTIFY pgrst, 'reload schema';
COMMIT;
