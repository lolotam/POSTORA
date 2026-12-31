-- Read-only precheck for media_evidence_private.protected_ids before
-- reapplying 20261229005000_media_video_evidence_600.sql (#813, Phase 9.2).
--
-- WHY THIS EXISTS. The migration's compatibility check for an existing
-- registry counts only attributes named media_file_id. An extra live column
-- on media_evidence_private.protected_ids is therefore accepted on
-- reapplication. This check refuses a missing registry or any column shape
-- other than the single live column media_file_id uuid NOT NULL that is
-- neither generated nor identity, with the primary key on that exact column.
-- It applies only to an existing registry before reapplication; it does not
-- cover a first install, which the migration itself refuses when dedicated
-- objects already exist.
--
-- CONTRACT. Run this file inside the caller's own BEGIN READ ONLY transaction.
-- The file contains one read-only DO block: no psql meta-commands, no
-- transaction control, no catalog or row writes and no grants. It reads
-- pg_catalog only and performs no row reads or updates, so existing
-- reservations are preserved untouched. Every refusal raises SQLSTATE P0001
-- with a fixed sanitized message.
--
-- STATIC SCOPE (refused unless all hold):
--   * the caller transaction is READ ONLY;
--   * schema media_evidence_private and ordinary table protected_ids exist;
--   * exactly one live (attnum > 0, not dropped) column exists, named
--     media_file_id, of type uuid, NOT NULL, not generated and not identity,
--     at attnum 1;
--   * exactly one PRIMARY KEY constraint exists on that exact column.
DO $precheck$
DECLARE
  v_schema_oid oid;
  v_table_oid oid;
  v_relkind "char";
  v_uuid_oid oid;
  v_live_cols bigint;
  v_max_attnum smallint;
  v_col_name name;
  v_col_type oid;
  v_col_notnull boolean;
  v_col_generated "char";
  v_col_identity "char";
  v_col_attnum smallint;
  v_pk_count bigint;
  v_pk_matches boolean;
BEGIN
  IF pg_catalog.current_setting('transaction_read_only') IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'media video registry precheck: caller transaction must be READ ONLY'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT n.oid
    INTO v_schema_oid
    FROM pg_catalog.pg_namespace n
   WHERE n.nspname = 'media_evidence_private';
  IF v_schema_oid IS NULL THEN
    RAISE EXCEPTION 'media video registry precheck: schema media_evidence_private is missing'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT c.oid, c.relkind
    INTO v_table_oid, v_relkind
    FROM pg_catalog.pg_class c
   WHERE c.relnamespace = v_schema_oid
     AND c.relname = 'protected_ids';
  IF v_table_oid IS NULL THEN
    RAISE EXCEPTION 'media video registry precheck: table media_evidence_private.protected_ids is missing'
      USING ERRCODE = 'P0001';
  END IF;
  IF v_relkind <> 'r' THEN
    RAISE EXCEPTION 'media video registry precheck: media_evidence_private.protected_ids is not an ordinary table'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT t.oid
    INTO v_uuid_oid
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname = 'pg_catalog'
     AND t.typname = 'uuid';
  IF v_uuid_oid IS NULL THEN
    RAISE EXCEPTION 'media video registry precheck: uuid type is missing'
      USING ERRCODE = 'P0001';
  END IF;

  -- Count every live column, never a filtered subset, so an extra live column
  -- is refused.
  SELECT count(*)
    INTO v_live_cols
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = v_table_oid
     AND a.attnum > 0
     AND NOT a.attisdropped;
  IF v_live_cols <> 1 THEN
    RAISE EXCEPTION 'media video registry precheck: media_evidence_private.protected_ids has an incompatible column set'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT max(a.attnum)
    INTO v_max_attnum
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = v_table_oid
     AND a.attnum > 0
     AND NOT a.attisdropped;

  SELECT a.attname, a.atttypid, a.attnotnull, a.attgenerated, a.attidentity, a.attnum
    INTO v_col_name, v_col_type, v_col_notnull, v_col_generated, v_col_identity, v_col_attnum
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = v_table_oid
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF v_col_name IS DISTINCT FROM 'media_file_id'::name
     OR v_col_type IS DISTINCT FROM v_uuid_oid
     OR NOT v_col_notnull
     OR v_col_generated <> ''
     OR v_col_identity <> ''
     OR v_col_attnum <> 1
     OR v_max_attnum <> 1 THEN
    RAISE EXCEPTION 'media video registry precheck: media_evidence_private.protected_ids has an incompatible column definition'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*),
         coalesce(bool_or(
           con.conkey IS NOT NULL
           AND con.conkey = ARRAY[v_col_attnum]::int2[]
         ), false)
    INTO v_pk_count, v_pk_matches
    FROM pg_catalog.pg_constraint con
   WHERE con.conrelid = v_table_oid
     AND con.contype = 'p';
  IF v_pk_count <> 1 OR NOT v_pk_matches THEN
    RAISE EXCEPTION 'media video registry precheck: media_evidence_private.protected_ids has an incompatible primary key'
      USING ERRCODE = 'P0001';
  END IF;
END
$precheck$;
