-- Protect video inspection evidence on public.media_files (#600, Phase 3).
--
-- WHY THIS EXISTS. `20261001100000_media_retention.sql` grants authenticated
-- users UPDATE on media_files.metadata and the owner RLS policy lets them
-- edit their own row. #810's `_shared/reelVideo.ts` trusts the metadata keys
-- `video_track_confirmed` and `video_track_version` as inspection proof for
-- the row's current content version, so a client that deletes both keys turns
-- an inspected video back into a legacy-eligible one, and a client that
-- writes them can forge proof. Application checks cannot fix this: the table
-- must refuse the write itself, keyed on the actual database role
-- (`current_user`), never on caller-supplied JWT claims or settings.
--
-- WHAT THE GUARD DOES.
--   * BEFORE INSERT OR UPDATE row trigger `media_video_evidence_guard`, with
--     an invoker (SECURITY INVOKER) plpgsql function and a fixed search_path.
--     It fires after `media_admitted_identity_guard` (20261118260000) because
--     trigger names run in alphabetical order, so it sees the final
--     `current_object_version` the admitted guard may have bumped.
--   * Evidence keys count only as top-level keys of a JSON object; array
--     elements and scalars are ignored.
--   * Clients (`authenticated`, `anon`, and any role other than the trusted
--     service writer `service_role`, including the table owner and
--     superusers) may not supply either key on INSERT or alter either key's
--     presence or exact value on UPDATE (removal and JSON null <-> absent both
--     count). Refusals raise SQLSTATE 42501.
--   * On a row that already carries either key, clients may not change the
--     row's identity: id, user_id, file_path, storage_bucket,
--     cloudinary_public_id, current_object_version, file_type, mime_type,
--     file_size, workspace_id, or metadata.content_sha256.
--   * Trusted writer is `service_role` only. Evidence is preserved when the
--     trusted write leaves the identity unchanged and supplies (or carries) a
--     boolean `video_track_confirmed` pair on a video row (`file_type =
--     'video'`) whose `video_track_version` equals the positive final stored
--     `current_object_version`. On a trusted identity change the pair is
--     accepted only if the version advanced and the pair matches the new
--     version. An explicit unverified sentinel
--     (`{"video_track_confirmed": null}` with no version key) is preserved.
--     Anything else on an evidenced row - omitted evidence, a non-video row,
--     a zero or negative version, a carried-over old pair, a version mismatch,
--     a path change without a version advance, or evidence on a non-video
--     replacement - is rewritten to that unverified sentinel (unrelated
--     metadata keys kept), never to a keyless row.
--   * No grants, no RLS or quota or retention changes, no bulk rewrite.
--
-- PROTECTED ID CONTINUITY (#812 round one). A Library ID that carried either
-- evidence key must never reappear keyless after deletion. Once a row first
-- persists with either key, its UUID is permanently reserved in the private
-- registry `media_evidence_private.protected_ids(media_file_id uuid PRIMARY
-- KEY)` - one column only, no owner or payload, no cascading FK. The schema
-- and table are revoked from PUBLIC, anon, authenticated and service_role.
--   * The reservation is enforced by the trigger-only SECURITY DEFINER
--     function `public.media_video_evidence_protected_ids_guard()` with a
--     fixed `search_path = pg_catalog, pg_temp`, fully qualified registry
--     references and no client EXECUTE grant. It runs independently of any
--     caller-supplied role or claim.
--   * BEFORE INSERT OR UPDATE (`..._pre`, alphabetically after
--     `media_video_evidence_guard` so it sees the final evidence decision):
--     whenever the row introduces an ID (INSERT, or UPDATE changing id), the
--     function atomically claims the UUID on the registry primary key
--     (`INSERT ... ON CONFLICT DO NOTHING`) and immediately releases that
--     temporary claim for the row write itself. A failed claim means the ID
--     is already reserved and is refused with SQLSTATE 42501 for every role,
--     including keyless inserts and reassignment to another owner. Same-ID
--     updates of the original live row and ordinary DELETEs stay allowed.
--   * AFTER INSERT OR UPDATE (`..._post`): when the final stored row carries
--     either top-level evidence key, the UUID is permanently inserted into
--     the registry (`ON CONFLICT DO NOTHING`). Because the temporary claim is
--     released and the permanent reservation happens only after the row
--     actually persists, skipped or cancelled inserts/upserts leave no
--     phantom reservation, and a failed statement rolls its reservation back
--     atomically. Deletion never removes a reservation.
--
-- PREFLIGHT. One transaction takes SHARE ROW EXCLUSIVE on public.media_files
-- before checking anything and holds it through trigger installation, with
-- bounded lock and statement timeouts. Before a first install (no established
-- guard: trigger and function both present and matching) every existing row
-- is checked for either key at the top level of a JSON object; any match
-- refuses the migration so pre-existing client metadata is never certified,
-- and any pre-existing dedicated schema, registry, function or trigger
-- refuses as a conflicting object. On an established install the private
-- registry schema and table must already exist with the exact compatible
-- definition (single uuid primary key, no foreign keys); a missing or
-- conflicting registry fails closed. A function or trigger with the same name
-- but an incompatible definition (including a column-limited trigger), a
-- disabled trigger, a missing expected column or a non-table
-- public.media_files also refuses the migration. Reapplying on the migrated
-- state reinstalls the same function and trigger definitions, preserves the
-- registry and leaves stored rows unchanged.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1.
--
-- ROLLBACK (bounded, transactional). Only before any dependent writer (#810
-- or later) relies on this guard, and only from a verified baseline. Never
-- remove protection while consumers depend on it, and never erase or rewrite
-- evidence or delete reservations to make the check pass; the transaction
-- below aborts and rolls back if evidence exists OR if any protected ID
-- remains reserved, including after its media row was deleted. Before first
-- use it removes only dedicated objects created by this release in dependency
-- order; never drop a shared schema and never use CASCADE.
--   1. Prove the objects belong to this migration:
--      SELECT p.oid, p.prosecdef, p.proconfig
--        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--       WHERE n.nspname = 'public'
--         AND p.proname IN ('media_video_evidence_guard',
--                           'media_video_evidence_protected_ids_guard');
--      SELECT t.tgname, t.tgenabled, t.tgtype, t.tgfoid
--        FROM pg_trigger t
--       WHERE t.tgrelid = 'public.media_files'::regclass
--         AND t.tgname IN ('media_video_evidence_guard',
--                          'media_video_evidence_protected_ids_pre',
--                          'media_video_evidence_protected_ids_post');
--      SELECT n.oid, n.nspowner, c.relname, c.relkind
--        FROM pg_namespace n
--        LEFT JOIN pg_class c ON c.relnamespace = n.oid
--       WHERE n.nspname = 'media_evidence_private';
--   2. Confirm no deployed writer expects version-matched evidence to be
--      validated by this trigger and no writer depends on protected IDs.
--   3. Roll back in one bounded transaction. The table lock is held from
--      before the evidence and registry checks through the drops; the DO
--      block raises and aborts the whole transaction if any row carries
--      either protected key or any UUID remains reserved.
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   SET LOCAL statement_timeout = '30s';
--   LOCK TABLE public.media_files IN SHARE ROW EXCLUSIVE MODE;
--   DO $rollback$
--   DECLARE
--     v_evidence bigint;
--     v_reserved bigint := 0;
--     v_registry_exists boolean;
--   BEGIN
--     SELECT count(*)
--       INTO v_evidence
--       FROM public.media_files m
--      WHERE m.metadata IS NOT NULL
--        AND jsonb_typeof(m.metadata) = 'object'
--        AND (m.metadata ? 'video_track_confirmed' OR m.metadata ? 'video_track_version');
--     IF v_evidence > 0 THEN
--       RAISE EXCEPTION '% row(s) carry video track evidence; refusing to roll back the guard', v_evidence;
--     END IF;
--     SELECT EXISTS (
--       SELECT 1
--         FROM pg_catalog.pg_class c
--         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
--        WHERE n.nspname = 'media_evidence_private'
--          AND c.relname = 'protected_ids'
--          AND c.relkind = 'r'
--     ) INTO v_registry_exists;
--     IF v_registry_exists THEN
--       EXECUTE 'SELECT count(*) FROM media_evidence_private.protected_ids'
--         INTO v_reserved;
--     END IF;
--     IF v_reserved > 0 THEN
--       RAISE EXCEPTION '% protected media ID(s) remain reserved; refusing to roll back the guard', v_reserved;
--     END IF;
--   END
--   $rollback$;
--   DROP TRIGGER media_video_evidence_protected_ids_post ON public.media_files;
--   DROP TRIGGER media_video_evidence_protected_ids_pre ON public.media_files;
--   DROP TRIGGER media_video_evidence_guard ON public.media_files;
--   DROP FUNCTION public.media_video_evidence_protected_ids_guard();
--   DROP FUNCTION public.media_video_evidence_guard();
--   DROP TABLE media_evidence_private.protected_ids;
--   DROP SCHEMA media_evidence_private;
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

LOCK TABLE public.media_files IN SHARE ROW EXCLUSIVE MODE;

DO $preflight$
DECLARE
  v_function_body constant text := $body$
DECLARE
  v_trusted boolean;
  v_old_c_present boolean := false;
  v_old_v_present boolean := false;
  v_new_c_present boolean := false;
  v_new_v_present boolean := false;
  v_old_c jsonb;
  v_old_v jsonb;
  v_new_c jsonb;
  v_new_v jsonb;
  v_old_sha_present boolean := false;
  v_new_sha_present boolean := false;
  v_old_sha jsonb;
  v_new_sha jsonb;
  v_old_ev boolean;
  v_new_ev boolean;
  v_identity_changed boolean;
  v_version_advanced boolean;
  v_fresh boolean;
  v_base jsonb;
BEGIN
  -- Trusted writer is the actual database role backing the write:
  -- service_role only, never a caller-supplied claim and never the table
  -- owner or a superuser.
  v_trusted := current_user = 'service_role';

  -- Evidence keys count only as top-level keys of a JSON object.
  IF NEW.metadata IS NOT NULL AND jsonb_typeof(NEW.metadata) = 'object' THEN
    v_new_c_present := NEW.metadata ? 'video_track_confirmed';
    v_new_v_present := NEW.metadata ? 'video_track_version';
    v_new_c := NEW.metadata -> 'video_track_confirmed';
    v_new_v := NEW.metadata -> 'video_track_version';
    v_new_sha_present := NEW.metadata ? 'content_sha256';
    v_new_sha := NEW.metadata -> 'content_sha256';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_new_ev := v_new_c_present OR v_new_v_present;

    IF NOT v_trusted THEN
      IF v_new_ev THEN
        RAISE EXCEPTION 'media_files: clients cannot supply or alter video track evidence'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;

    IF NOT v_new_ev THEN
      RETURN NEW;
    END IF;

    -- Fresh boolean pair on a video row must match the positive stored version.
    IF v_new_c_present AND v_new_v_present
       AND NEW.file_type = 'video'
       AND coalesce(NEW.current_object_version, 0) > 0
       AND jsonb_typeof(v_new_c) = 'boolean'
       AND jsonb_typeof(v_new_v) = 'number'
       AND v_new_v = to_jsonb(NEW.current_object_version) THEN
      RETURN NEW;
    END IF;

    -- Explicit unverified sentinel: JSON null confirmed, no version key.
    IF v_new_c_present AND NOT v_new_v_present
       AND jsonb_typeof(v_new_c) = 'null' THEN
      RETURN NEW;
    END IF;

    IF NEW.metadata IS NOT NULL AND jsonb_typeof(NEW.metadata) = 'object' THEN
      v_base := NEW.metadata - 'video_track_confirmed' - 'video_track_version';
    ELSE
      v_base := '{}'::jsonb;
    END IF;
    NEW.metadata := v_base || '{"video_track_confirmed": null}'::jsonb;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF OLD.metadata IS NOT NULL AND jsonb_typeof(OLD.metadata) = 'object' THEN
    v_old_c_present := OLD.metadata ? 'video_track_confirmed';
    v_old_v_present := OLD.metadata ? 'video_track_version';
    v_old_c := OLD.metadata -> 'video_track_confirmed';
    v_old_v := OLD.metadata -> 'video_track_version';
    v_old_sha_present := OLD.metadata ? 'content_sha256';
    v_old_sha := OLD.metadata -> 'content_sha256';
  END IF;

  v_old_ev := v_old_c_present OR v_old_v_present;
  v_new_ev := v_new_c_present OR v_new_v_present;

  v_identity_changed :=
    NEW.id IS DISTINCT FROM OLD.id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.file_path IS DISTINCT FROM OLD.file_path
    OR NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
    OR NEW.cloudinary_public_id IS DISTINCT FROM OLD.cloudinary_public_id
    OR NEW.current_object_version IS DISTINCT FROM OLD.current_object_version
    OR NEW.file_type IS DISTINCT FROM OLD.file_type
    OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
    OR NEW.file_size IS DISTINCT FROM OLD.file_size
    OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR v_old_sha_present IS DISTINCT FROM v_new_sha_present
    OR v_old_sha IS DISTINCT FROM v_new_sha;

  IF NOT v_trusted THEN
    -- Compare both key presence and exact JSON values: removal and
    -- JSON null <-> absent are both changes.
    IF v_old_c_present IS DISTINCT FROM v_new_c_present
       OR v_old_c IS DISTINCT FROM v_new_c
       OR v_old_v_present IS DISTINCT FROM v_new_v_present
       OR v_old_v IS DISTINCT FROM v_new_v THEN
      RAISE EXCEPTION 'media_files: clients cannot supply or alter video track evidence'
        USING ERRCODE = '42501';
    END IF;

    IF v_old_ev AND v_identity_changed THEN
      RAISE EXCEPTION 'media_files: clients cannot change the identity of an evidenced media row'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT v_old_ev AND NOT v_new_ev THEN
    RETURN NEW;
  END IF;

  v_version_advanced := coalesce(NEW.current_object_version, 1)
                        > coalesce(OLD.current_object_version, 1);

  v_fresh := v_new_c_present AND v_new_v_present
    AND NEW.file_type = 'video'
    AND coalesce(NEW.current_object_version, 0) > 0
    AND jsonb_typeof(v_new_c) = 'boolean'
    AND jsonb_typeof(v_new_v) = 'number'
    AND v_new_v = to_jsonb(NEW.current_object_version);

  -- Explicit unverified sentinel is preserved as-is.
  IF v_new_c_present AND NOT v_new_v_present
     AND jsonb_typeof(v_new_c) = 'null' THEN
    RETURN NEW;
  END IF;

  -- Unchanged evidence and identity permit normal edits. A trusted identity
  -- change is trusted only with an advanced version and a fresh pair that
  -- matches the final stored version.
  IF v_fresh AND (v_version_advanced OR NOT v_identity_changed) THEN
    RETURN NEW;
  END IF;

  -- Omitted, stale, mismatched or unversioned evidence on an evidenced row
  -- becomes the unverified sentinel; never drop both keys back to legacy.
  IF NEW.metadata IS NOT NULL AND jsonb_typeof(NEW.metadata) = 'object' THEN
    v_base := NEW.metadata - 'video_track_confirmed' - 'video_track_version';
  ELSE
    v_base := '{}'::jsonb;
  END IF;
  NEW.metadata := v_base || '{"video_track_confirmed": null}'::jsonb;
  RETURN NEW;
END;
$body$;
  v_protected_body constant text := $pbody$
DECLARE
  v_introduces boolean;
  v_claimed integer;
BEGIN
  IF TG_WHEN = 'BEFORE' THEN
    IF TG_OP = 'INSERT' THEN
      v_introduces := true;
    ELSE
      v_introduces := NEW.id IS DISTINCT FROM OLD.id;
    END IF;

    IF NOT v_introduces THEN
      RETURN NEW;
    END IF;

    -- Atomic claim on the registry primary key: a conflicting reservation
    -- blocks on uniqueness until the owning transaction finishes, so two
    -- concurrent claims of one ID cannot both succeed. The temporary row is
    -- released at once; only the AFTER trigger reserves an ID permanently,
    -- and only after the media row actually persisted.
    INSERT INTO media_evidence_private.protected_ids (media_file_id)
    VALUES (NEW.id)
    ON CONFLICT (media_file_id) DO NOTHING;
    GET DIAGNOSTICS v_claimed = ROW_COUNT;
    IF v_claimed = 0 THEN
      RAISE EXCEPTION 'media_files: media ID belongs to protected video track evidence and cannot be reused'
        USING ERRCODE = '42501';
    END IF;
    DELETE FROM media_evidence_private.protected_ids
     WHERE media_file_id = NEW.id;
    RETURN NEW;
  END IF;

  -- AFTER: permanently reserve the ID once the row persists with either
  -- top-level evidence key.
  IF NEW.metadata IS NOT NULL
     AND pg_catalog.jsonb_typeof(NEW.metadata) = 'object'
     AND (NEW.metadata ? 'video_track_confirmed'
          OR NEW.metadata ? 'video_track_version') THEN
    INSERT INTO media_evidence_private.protected_ids (media_file_id)
    VALUES (NEW.id)
    ON CONFLICT (media_file_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$pbody$;
  v_relkind "char";
  v_col_count bigint;
  v_proc_count bigint;
  v_function_compatible boolean;
  v_function_oid oid;
  v_trg_count bigint;
  v_trigger_compatible boolean;
  v_pre_existing bigint;
  v_established boolean;
  v_schema_count bigint;
  v_registry_count bigint;
  v_registry_oid oid;
  v_registry_relkind "char";
  v_registry_col_count bigint;
  v_registry_col_compatible boolean;
  v_registry_pk_compatible boolean;
  v_registry_attnum smallint;
  v_registry_pk bigint;
  v_registry_fk bigint;
  v_registry_incoming_fk bigint;
  v_extra_relations bigint;
  v_registry_compatible boolean;
  v_registry_present boolean;
  v_protected_proc_count bigint;
  v_protected_proc_compatible boolean;
  v_protected_function_oid oid;
  v_pre_trg_count bigint;
  v_pre_trg_compatible boolean;
  v_post_trg_count bigint;
  v_post_trg_compatible boolean;
  v_first_install boolean := false;
BEGIN
  SELECT c.relkind
    INTO v_relkind
    FROM pg_catalog.pg_class c
   WHERE c.oid = 'public.media_files'::regclass;

  IF v_relkind IS NULL OR v_relkind NOT IN ('r', 'p') THEN
    RAISE EXCEPTION 'public.media_files is not an ordinary table';
  END IF;

  SELECT count(*)
    INTO v_col_count
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.media_files'::regclass
     AND a.attnum > 0
     AND NOT a.attisdropped
     AND a.attname = ANY (ARRAY[
       'id', 'user_id', 'file_path', 'storage_bucket', 'cloudinary_public_id',
       'current_object_version', 'file_type', 'mime_type', 'file_size',
       'workspace_id', 'metadata'
     ]);
  IF v_col_count <> 11 THEN
    RAISE EXCEPTION 'public.media_files is missing columns required by the video evidence guard';
  END IF;

  SELECT count(*),
         coalesce(bool_or(
           l.lanname = 'plpgsql'
           AND p.prokind = 'f'
           AND p.pronargs = 0
           AND p.prorettype = 'trigger'::regtype
           AND NOT p.prosecdef
           AND p.proconfig = ARRAY['search_path=public, pg_temp']
           AND p.prosrc = v_function_body
         ), false)
    INTO v_proc_count, v_function_compatible
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
   WHERE n.nspname = 'public'
     AND p.proname = 'media_video_evidence_guard';

  IF v_proc_count > 1 OR (v_proc_count = 1 AND NOT v_function_compatible) THEN
    RAISE EXCEPTION 'function public.media_video_evidence_guard exists with an incompatible definition';
  END IF;

  IF v_proc_count = 1 THEN
    SELECT p.oid
      INTO v_function_oid
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'media_video_evidence_guard';
  END IF;

  SELECT count(*),
         coalesce(bool_or(
           NOT t.tgisinternal
           AND t.tgenabled = 'O'
           AND t.tgtype = 23 -- BEFORE (2) ROW (1) INSERT (4) UPDATE (16)
           AND t.tgnargs = 0
           AND t.tgattr = ''::int2vector -- not a column-limited trigger
           AND t.tgqual IS NULL
           AND t.tgfoid = v_function_oid
         ), false)
    INTO v_trg_count, v_trigger_compatible
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.media_files'::regclass
     AND t.tgname = 'media_video_evidence_guard';

  IF v_trg_count > 0 AND (v_function_oid IS NULL OR NOT v_trigger_compatible) THEN
    RAISE EXCEPTION 'trigger media_video_evidence_guard on public.media_files exists with an incompatible or disabled definition';
  END IF;

  -- Established guard: our enabled BEFORE INSERT/UPDATE trigger backed by our
  -- compatible function. Anything less is a first install, which must find
  -- zero rows already carrying evidence keys and no pre-existing dedicated
  -- objects of this release.
  v_established := (v_trg_count = 1 AND v_function_oid IS NOT NULL);

  -- Protected-ID registry guard function.
  SELECT count(*),
         coalesce(bool_or(
           l.lanname = 'plpgsql'
           AND p.prokind = 'f'
           AND p.pronargs = 0
           AND p.prorettype = 'trigger'::regtype
           AND p.prosecdef
           AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
           AND p.prosrc = v_protected_body
         ), false)
    INTO v_protected_proc_count, v_protected_proc_compatible
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
   WHERE n.nspname = 'public'
     AND p.proname = 'media_video_evidence_protected_ids_guard';

  IF v_protected_proc_count > 1
     OR (v_protected_proc_count = 1 AND NOT v_protected_proc_compatible) THEN
    RAISE EXCEPTION 'function public.media_video_evidence_protected_ids_guard exists with an incompatible definition';
  END IF;

  IF v_protected_proc_count = 1 THEN
    SELECT p.oid
      INTO v_protected_function_oid
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname = 'media_video_evidence_protected_ids_guard';
  END IF;

  -- Protected-ID registry triggers: BEFORE claim/release and AFTER reserve.
  SELECT count(*),
         coalesce(bool_or(
           NOT t.tgisinternal
           AND t.tgenabled = 'O'
           AND t.tgtype = 23 -- BEFORE (2) ROW (1) INSERT (4) UPDATE (16)
           AND t.tgnargs = 0
           AND t.tgattr = ''::int2vector
           AND t.tgqual IS NULL
           AND t.tgfoid = v_protected_function_oid
         ), false)
    INTO v_pre_trg_count, v_pre_trg_compatible
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.media_files'::regclass
     AND t.tgname = 'media_video_evidence_protected_ids_pre';

  SELECT count(*),
         coalesce(bool_or(
           NOT t.tgisinternal
           AND t.tgenabled = 'O'
           AND t.tgtype = 21 -- AFTER ROW (1) INSERT (4) UPDATE (16)
           AND t.tgnargs = 0
           AND t.tgattr = ''::int2vector
           AND t.tgqual IS NULL
           AND t.tgfoid = v_protected_function_oid
         ), false)
    INTO v_post_trg_count, v_post_trg_compatible
    FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'public.media_files'::regclass
     AND t.tgname = 'media_video_evidence_protected_ids_post';

  IF v_pre_trg_count > 0
     AND (v_protected_function_oid IS NULL OR NOT v_pre_trg_compatible) THEN
    RAISE EXCEPTION 'trigger media_video_evidence_protected_ids_pre on public.media_files exists with an incompatible or disabled definition';
  END IF;
  IF v_post_trg_count > 0
     AND (v_protected_function_oid IS NULL OR NOT v_post_trg_compatible) THEN
    RAISE EXCEPTION 'trigger media_video_evidence_protected_ids_post on public.media_files exists with an incompatible or disabled definition';
  END IF;

  -- Private registry schema, table and compatibility.
  SELECT count(*)
    INTO v_schema_count
    FROM pg_catalog.pg_namespace n
   WHERE n.nspname = 'media_evidence_private';

  v_registry_present := false;
  IF v_schema_count = 1 THEN
    SELECT count(*)
      INTO v_registry_count
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'media_evidence_private'
       AND c.relname = 'protected_ids'
       AND c.relkind = 'r';

    IF v_registry_count > 1 THEN
      RAISE EXCEPTION 'media_evidence_private.protected_ids exists with an incompatible definition';
    END IF;

    IF v_registry_count = 1 THEN
      v_registry_present := true;
      SELECT c.oid
        INTO v_registry_oid
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'media_evidence_private'
         AND c.relname = 'protected_ids';

      SELECT count(*),
             coalesce(bool_or(
               a.attname = 'media_file_id'
               AND a.atttypid = 'uuid'::regtype
               AND a.attnotnull
               AND NOT a.attisdropped
               AND a.attgenerated = ''
               AND a.attidentity = ''
             ), false),
             max(a.attnum)
        INTO v_registry_col_count,
             v_registry_col_compatible,
             v_registry_attnum
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = v_registry_oid
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND a.attname = 'media_file_id';

      SELECT count(*),
             coalesce(bool_or(
               con.contype = 'p'
               AND con.conkey = ARRAY[v_registry_attnum]
             ), false)
        INTO v_registry_pk, v_registry_pk_compatible
        FROM pg_catalog.pg_constraint con
       WHERE con.conrelid = v_registry_oid
         AND con.contype = 'p';

      SELECT count(*)
        INTO v_registry_fk
        FROM pg_catalog.pg_constraint con
       WHERE con.conrelid = v_registry_oid
         AND con.contype = 'f';

      SELECT count(*)
        INTO v_registry_incoming_fk
        FROM pg_catalog.pg_constraint con
       WHERE con.confrelid = v_registry_oid;

      SELECT count(*)
        INTO v_extra_relations
        FROM pg_catalog.pg_class c
       WHERE c.relnamespace = (
               SELECT n.oid
                 FROM pg_catalog.pg_namespace n
                WHERE n.nspname = 'media_evidence_private'
             )
         AND c.relkind NOT IN ('i', 'I')
         AND c.relname <> 'protected_ids';

      v_registry_compatible :=
        v_registry_col_count = 1
        AND v_registry_col_compatible
        AND v_registry_attnum = 1
        AND v_registry_pk = 1
        AND v_registry_pk_compatible
        AND v_registry_fk = 0
        AND v_registry_incoming_fk = 0
        AND v_extra_relations = 0;

      IF NOT v_registry_compatible THEN
        RAISE EXCEPTION 'media_evidence_private.protected_ids exists with an incompatible definition';
      END IF;

      -- Ensure no browser role or PUBLIC holds privileges on the registry.
      IF has_schema_privilege('anon', 'media_evidence_private', 'USAGE')
         OR has_schema_privilege('authenticated', 'media_evidence_private', 'USAGE') THEN
        RAISE EXCEPTION 'media_evidence_private must not be usable by browser roles';
      END IF;
    END IF;
  ELSIF v_schema_count > 1 THEN
    RAISE EXCEPTION 'media_evidence_private schema lookup is ambiguous';
  END IF;

  IF v_established THEN
    -- Reapply: every dedicated object must already exist with a compatible
    -- definition and the registry must be intact.
    IF v_protected_function_oid IS NULL THEN
      RAISE EXCEPTION 'established media video evidence guard is missing public.media_video_evidence_protected_ids_guard';
    END IF;
    IF v_pre_trg_count <> 1 OR v_post_trg_count <> 1 THEN
      RAISE EXCEPTION 'established media video evidence guard is missing its protected ID triggers';
    END IF;
    IF NOT v_registry_present THEN
      RAISE EXCEPTION 'established media video evidence guard is missing media_evidence_private.protected_ids';
    END IF;
  ELSE
    -- First install: refuse any pre-existing dedicated or conflicting object,
    -- and refuse if any row already carries evidence keys.
    IF v_schema_count > 0 THEN
      RAISE EXCEPTION 'schema media_evidence_private already exists; refusing a first install over conflicting objects';
    END IF;
    IF v_protected_proc_count > 0 OR v_pre_trg_count > 0 OR v_post_trg_count > 0 THEN
      RAISE EXCEPTION 'protected media ID guard objects already exist without an established evidence guard';
    END IF;

    SELECT count(*)
      INTO v_pre_existing
      FROM public.media_files m
     WHERE m.metadata IS NOT NULL
       AND jsonb_typeof(m.metadata) = 'object'
       AND (m.metadata ? 'video_track_confirmed' OR m.metadata ? 'video_track_version');
    IF v_pre_existing > 0 THEN
      RAISE EXCEPTION 'public.media_files has % row(s) carrying video track evidence keys without an established guard; refusing to certify pre-existing metadata', v_pre_existing;
    END IF;

    EXECUTE 'CREATE SCHEMA media_evidence_private';
  END IF;

  IF NOT v_registry_present THEN
    EXECUTE 'CREATE TABLE media_evidence_private.protected_ids (media_file_id uuid PRIMARY KEY)';
  END IF;

  EXECUTE 'REVOKE ALL ON SCHEMA media_evidence_private FROM PUBLIC, anon, authenticated, service_role';
  EXECUTE 'REVOKE ALL ON TABLE media_evidence_private.protected_ids FROM PUBLIC, anon, authenticated, service_role';
  EXECUTE 'ALTER TABLE media_evidence_private.protected_ids ENABLE ROW LEVEL SECURITY';

  EXECUTE format(
    $ddl$CREATE OR REPLACE FUNCTION public.media_video_evidence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS %L$ddl$, v_function_body);

  EXECUTE format(
    $ddl$CREATE OR REPLACE FUNCTION public.media_video_evidence_protected_ids_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS %L$ddl$, v_protected_body);
END
$preflight$;

REVOKE ALL ON FUNCTION public.media_video_evidence_guard()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.media_video_evidence_protected_ids_guard()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS media_video_evidence_guard ON public.media_files;
CREATE TRIGGER media_video_evidence_guard
  BEFORE INSERT OR UPDATE ON public.media_files
  FOR EACH ROW EXECUTE FUNCTION public.media_video_evidence_guard();

DROP TRIGGER IF EXISTS media_video_evidence_protected_ids_pre ON public.media_files;
CREATE TRIGGER media_video_evidence_protected_ids_pre
  BEFORE INSERT OR UPDATE ON public.media_files
  FOR EACH ROW EXECUTE FUNCTION public.media_video_evidence_protected_ids_guard();

DROP TRIGGER IF EXISTS media_video_evidence_protected_ids_post ON public.media_files;
CREATE TRIGGER media_video_evidence_protected_ids_post
  AFTER INSERT OR UPDATE ON public.media_files
  FOR EACH ROW EXECUTE FUNCTION public.media_video_evidence_protected_ids_guard();

NOTIFY pgrst, 'reload schema';
COMMIT;
