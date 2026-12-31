-- Media upload key ledger (#621 item 4, Phase 9.2).
--
-- WHY THIS EXISTS. A keyed upload was deduplicated by a scalar
-- media_files.metadata.idempotency_key lookup taken before any provider
-- write. That lookup cannot see an upload another request is still
-- performing, cannot make the media row and its provider state commit
-- together, and cannot represent a second key that legitimately binds to the
-- same already-uploaded object. This migration adds a service-only durable
-- ledger keyed by (owner, operation key) and one RPC that serializes every
-- keyed operation on that pair.
--
-- THE LEDGER. public.media_upload_idempotency_keys stores one row per
-- (user_id, idempotency_key): the request fingerprint (lowercase SHA-256
-- hex), the claim id, a pending or completed status, and for a completed
-- receipt the media row id, its exact object version, the ready providers
-- (stored_in), the partial flag and the five-minute completion window
-- (completed_at / expires_at). It stores no source URL, no provider error
-- and no provider payload. There is no foreign key to media_files, so media
-- deletion or replacement can never repoint or erase a receipt: a stale
-- receipt stays and replay refuses it. The owning auth user FK cascades.
--
-- THE RPC. public.media_upload_key_621(user, key, fingerprint, action,
-- payload) is SECURITY INVOKER with a fixed search_path and service_role-only
-- EXECUTE. Its payload is server-built. Every call validates the key,
-- fingerprint and associations, then takes the same transaction-scoped
-- advisory lock for the owner/key pair before reading or writing the row, so
-- same-key operations serialize in the database and no transaction is held
-- across HTTP. It then purges expired completed receipts for this owner only
-- (bounded, using the expiry index; per-key expiry is also enforced), checks
-- that every supplied social account belongs to the effective owner in this
-- transaction, and dispatches:
--   * lookup  - miss when no receipt exists; conflict on a different
--               fingerprint; busy on a pending receipt; replay or stale on a
--               completed one.
--   * bind    - no receipt: lock the live row, require the same owner, the
--               exact object version and a retention_state other than
--               'deleting' (stale otherwise; only with allowObjectChanged on
--               a changed version may it return object_changed), merge the
--               supplied associations by set union without touching metadata,
--               derive stored_in from the live ready provider rows ([] when
--               there is none) and record the completed receipt. Existing
--               receipt: replay/stale with the original identity.
--   * claim   - no receipt: insert one pending claim and return its claim id.
--               Any other contender is busy/replay/conflict/stale. No
--               provider writes are authorized for a non-winner.
--   * finish  - only a pending receipt with the same fingerprint and the
--               exact claim id may insert (missing receipt, wrong claim or
--               different fingerprint is conflict, never an insert). It
--               inserts the media row with owner and object version 1
--               explicitly (existing quota and evidence triggers fire), its
--               final provider rows (failed providers get a fixed safe
--               reason) and the completed receipt in one statement, so any
--               failure rolls everything back and leaves the pending claim
--               blocked for reconciliation. Expired completed keys are
--               purged above; pending claims are never expired or released
--               on a timer.
-- A completed receipt returns kind 'replay' with mediaFileId, objectVersion,
-- url, publicId, storedIn and partial only after locking the live media row
-- and confirming the same owner, the exact object version and a
-- retention_state other than 'deleting'; otherwise it returns 'stale' and
-- never re-uploads. Replay and bind merge supplied platforms and
-- socialAccountIds by set union, keeping existing order, and validate
-- ownership first. Invalid input or ownership raises a fixed sanitized
-- exception (SQLSTATE P0001); results use 'kind' as the discriminator and
-- never include raw database details. Every busy, conflict, stale or
-- object_changed refusal writes exactly one sanitized system_logs row
-- (source media_upload_key_621, category media, level warn, owner p_user_id,
-- fixed message, metadata {reason, action} only; no key, URL, claim id or
-- payload); successful outcomes never log. A completed receipt verifies the
-- exact claim id on every finish before any replay or association write, and
-- completion timestamps are taken from clock_timestamp() at the moment the
-- receipt is completed, not from transaction start.
--
-- SERVICE ROLE ONLY. RLS is on with no policy at all. Every privilege is
-- revoked from PUBLIC, anon, authenticated and service_role (including the
-- default ALL grants a new public table receives), then only the grants the
-- RPC body needs as the invoker (SELECT, INSERT, UPDATE, DELETE on the
-- ledger) are given back to service_role. The browser roles get no table,
-- column or EXECUTE privilege. No existing table, trigger, policy or grant
-- is changed; existing quota triggers stay authoritative and legacy unkeyed,
-- replacement, skip-library and n8n paths are untouched.
--
-- LOCKS AND WAITS. Every wait inside the RPC is bounded: lock_timeout = 3s
-- and statement_timeout = 30s on the function (restored when it exits). The
-- advisory lock is hashtextextended(owner || separator || key) taken with
-- pg_advisory_xact_lock, so it is released at transaction end.
--
-- Apply as supabase_admin with ON_ERROR_STOP=1. Additive DDL only; the FK to
-- auth.users takes a brief lock on auth.users, the RPC itself takes no DDL
-- lock. Re-runnable (CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
-- CREATE OR REPLACE FUNCTION).
--
-- Rollback (ledger and every receipt preserved; no unprotected keyed path):
--   A row in public.media_upload_idempotency_keys is the only durable record
--   of an accepted keyed upload. A rollback NEVER drops that table, NEVER
--   deletes, truncates or rewrites a receipt, and NEVER replays an upload or
--   deletes uncertain media. First stop keyed writes from falling back to
--   the legacy scalar-key writer: keep Edge on a ledger-aware version or
--   suspend keyed upload requests while the ledger is retained; never route
--   accepted or pending keys through the legacy unkeyed insert path. Only if
--   the database entry point itself must be removed, fail keyed writes closed
--   by revoking EXECUTE instead of dropping the table:
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   SET LOCAL statement_timeout = '30s';
--   REVOKE EXECUTE ON FUNCTION public.media_upload_key_621(uuid, text, text, text, jsonb)
--     FROM service_role;
--   -- or, once no writer calls it at all:
--   -- DROP FUNCTION IF EXISTS public.media_upload_key_621(uuid, text, text, text, jsonb);
--   NOTIFY pgrst, 'reload schema';
--   COMMIT;
--   The receipt table stays in place with its service_role SELECT/INSERT/
--   UPDATE/DELETE grants and holds every accepted and pending claim.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.media_upload_idempotency_keys (
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  fingerprint text NOT NULL,
  claim_id uuid NOT NULL,
  status text NOT NULL,
  media_file_id uuid,
  object_version integer,
  stored_in text[] NOT NULL DEFAULT '{}'::text[],
  partial boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  expires_at timestamptz,
  CONSTRAINT media_upload_idempotency_keys_pkey PRIMARY KEY (user_id, idempotency_key),
  CONSTRAINT media_upload_idempotency_keys_key_check
    CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
  CONSTRAINT media_upload_idempotency_keys_fingerprint_check
    CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT media_upload_idempotency_keys_status_check
    CHECK (status IN ('pending', 'completed')),
  CONSTRAINT media_upload_idempotency_keys_state_check CHECK (
    (status = 'pending'
      AND media_file_id IS NULL
      AND object_version IS NULL
      AND completed_at IS NULL
      AND expires_at IS NULL)
    OR (status = 'completed'
      AND media_file_id IS NOT NULL
      AND object_version IS NOT NULL
      AND object_version > 0
      AND completed_at IS NOT NULL
      AND expires_at IS NOT NULL)
  )
);

COMMENT ON TABLE public.media_upload_idempotency_keys IS
  'Service-only durable key ledger for media uploads (#621): one row per '
  '(owner, idempotency key) with request fingerprint, claim id, pending or '
  'completed status, and for completed receipts the media id, exact object '
  'version, ready providers, partial flag and five-minute expiry. Stores no '
  'source URL, provider error or provider payload. No FK to media_files, so '
  'a receipt survives media deletion/replacement and replay refuses stale '
  'content; dies with the owning auth user.';

ALTER TABLE public.media_upload_idempotency_keys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.media_upload_idempotency_keys
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.media_upload_idempotency_keys
  TO service_role;

CREATE INDEX IF NOT EXISTS idx_media_upload_idempotency_keys_expiry
  ON public.media_upload_idempotency_keys (user_id, expires_at)
  WHERE status = 'completed';

CREATE OR REPLACE FUNCTION public.media_upload_key_621(
  p_user_id uuid,
  p_key text,
  p_fingerprint text,
  p_action text,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
SET lock_timeout = '3s'
SET statement_timeout = '30s'
AS $$
DECLARE
  v_receipt public.media_upload_idempotency_keys%ROWTYPE;
  v_media public.media_files%ROWTYPE;
  v_media_ins public.media_files%ROWTYPE;
  v_media_payload jsonb;
  v_platforms text[] := '{}'::text[];
  v_accounts text[] := '{}'::text[];
  v_account_uuids uuid[] := '{}'::uuid[];
  v_elem jsonb;
  v_val text;
  v_uuid uuid;
  v_owned integer;
  v_claim_id uuid;
  v_given_claim uuid;
  v_target_media uuid;
  v_target_version integer;
  v_allow_changed boolean := false;
  v_stored_in text[] := '{}'::text[];
  v_partial boolean := false;
  v_ready text[] := '{}'::text[];
  v_seen text[] := '{}'::text[];
  v_prov jsonb;
  v_provider text;
  v_pstatus text;
  v_idx integer;
  v_updated integer;
  v_merged_platforms text[];
  v_merged_accounts text[];
  v_media_id uuid;
  v_refusal text;
  v_completed_at timestamptz;
BEGIN
  -- 1. Shape validation (no table access yet).
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
  END IF;
  IF p_key IS NULL OR char_length(p_key) < 1 OR char_length(p_key) > 255 THEN
    RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
  END IF;
  IF p_fingerprint IS NULL OR p_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('lookup', 'bind', 'claim', 'finish') THEN
    RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
  END IF;

  -- associations: optional arrays of non-empty strings, default [].
  IF p_payload ? 'platforms' AND jsonb_typeof(p_payload->'platforms') <> 'null' THEN
    IF jsonb_typeof(p_payload->'platforms') <> 'array' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_payload->'platforms') LOOP
      IF jsonb_typeof(v_elem) <> 'string' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_val := v_elem #>> '{}';
      IF v_val IS NULL OR btrim(v_val) = '' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF NOT (v_val = ANY (v_platforms)) THEN
        v_platforms := array_append(v_platforms, v_val);
      END IF;
    END LOOP;
  END IF;

  IF p_payload ? 'socialAccountIds' AND jsonb_typeof(p_payload->'socialAccountIds') <> 'null' THEN
    IF jsonb_typeof(p_payload->'socialAccountIds') <> 'array' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    FOR v_elem IN SELECT value FROM jsonb_array_elements(p_payload->'socialAccountIds') LOOP
      IF jsonb_typeof(v_elem) <> 'string' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_val := v_elem #>> '{}';
      BEGIN
        v_uuid := v_val::uuid;
      EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END;
      IF v_uuid IS NULL THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF NOT (v_uuid = ANY (v_account_uuids)) THEN
        v_account_uuids := array_append(v_account_uuids, v_uuid);
        v_accounts := array_append(v_accounts, v_uuid::text);
      END IF;
    END LOOP;
  END IF;

  IF p_action = 'bind' THEN
    IF NOT (p_payload ? 'mediaFileId')
       OR jsonb_typeof(p_payload->'mediaFileId') <> 'string' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    BEGIN
      v_target_media := (p_payload->>'mediaFileId')::uuid;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END;
    IF v_target_media IS NULL THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF NOT (p_payload ? 'objectVersion')
       OR jsonb_typeof(p_payload->'objectVersion') <> 'number'
       OR (p_payload->>'objectVersion') !~ '^[0-9]{1,9}$' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    v_target_version := (p_payload->>'objectVersion')::integer;
    IF v_target_version IS NULL OR v_target_version < 1 THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF p_payload ? 'allowObjectChanged'
       AND jsonb_typeof(p_payload->'allowObjectChanged') <> 'null' THEN
      IF jsonb_typeof(p_payload->'allowObjectChanged') <> 'boolean' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_allow_changed := (p_payload->>'allowObjectChanged')::boolean;
    END IF;
  END IF;

  -- 2. Serialize every operation on this owner/key for the transaction.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_user_id::text || chr(31) || p_key, 621)
  );

  -- 3. Expire completed receipts only: bounded purge for this owner (indexed
  --    by (user_id, expires_at)), then the requested key itself in case the
  --    bounded purge did not reach it. Pending claims are never purged or
  --    released.
  DELETE FROM public.media_upload_idempotency_keys k
  WHERE k.ctid IN (
    SELECT c.ctid
    FROM public.media_upload_idempotency_keys c
    WHERE c.user_id = p_user_id
      AND c.status = 'completed'
      AND c.expires_at <= now()
    ORDER BY c.expires_at
    LIMIT 100
  );
  DELETE FROM public.media_upload_idempotency_keys
  WHERE user_id = p_user_id
    AND idempotency_key = p_key
    AND status = 'completed'
    AND expires_at <= now();

  -- 4. Every supplied social account must belong to the effective owner,
  --    checked inside this transaction before any association write.
  IF cardinality(v_account_uuids) > 0 THEN
    SELECT count(*) INTO v_owned
    FROM public.social_accounts sa
    WHERE sa.id = ANY (v_account_uuids)
      AND sa.user_id = p_user_id;
    IF v_owned <> cardinality(v_account_uuids) THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_ASSOCIATION' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  SELECT * INTO v_receipt
  FROM public.media_upload_idempotency_keys r
  WHERE r.user_id = p_user_id AND r.idempotency_key = p_key
  FOR UPDATE;

  -- 5-7. Decide and act. Every busy/conflict/stale/object_changed refusal
  --    returns through v_refusal; the labeled block logs it once and returns.
  <<outing_621>>
  BEGIN
  -- 5. No receipt for this owner/key.
  IF NOT FOUND THEN
    IF p_action = 'lookup' THEN
      RETURN jsonb_build_object('kind', 'miss');
    END IF;

    IF p_action = 'claim' THEN
      v_claim_id := gen_random_uuid();
      INSERT INTO public.media_upload_idempotency_keys
        (user_id, idempotency_key, fingerprint, claim_id, status,
         created_at, updated_at, claimed_at)
      VALUES
        (p_user_id, p_key, p_fingerprint, v_claim_id, 'pending',
         now(), now(), now());
      RETURN jsonb_build_object('kind', 'claimed', 'claimId', v_claim_id);
    END IF;

    IF p_action = 'bind' THEN
      SELECT * INTO v_media
      FROM public.media_files m
      WHERE m.id = v_target_media AND m.user_id = p_user_id
      FOR UPDATE;
      IF NOT FOUND THEN
        v_refusal := 'stale';
        EXIT outing_621;
      END IF;
      IF v_media.retention_state IS NOT DISTINCT FROM 'deleting' THEN
        v_refusal := 'stale';
        EXIT outing_621;
      END IF;
      IF v_media.current_object_version IS DISTINCT FROM v_target_version THEN
        IF v_allow_changed THEN
          v_refusal := 'object_changed';
          EXIT outing_621;
        END IF;
        v_refusal := 'stale';
        EXIT outing_621;
      END IF;

      -- Merge supplied associations by set union, keeping existing order.
      v_merged_platforms := COALESCE(v_media.platforms, '{}'::text[]);
      FOREACH v_val IN ARRAY v_platforms LOOP
        IF NOT (v_val = ANY (v_merged_platforms)) THEN
          v_merged_platforms := array_append(v_merged_platforms, v_val);
        END IF;
      END LOOP;
      v_merged_accounts := COALESCE(v_media.social_account_ids, '{}'::text[]);
      FOREACH v_val IN ARRAY v_accounts LOOP
        IF NOT (v_val = ANY (v_merged_accounts)) THEN
          v_merged_accounts := array_append(v_merged_accounts, v_val);
        END IF;
      END LOOP;
      IF v_merged_platforms IS DISTINCT FROM COALESCE(v_media.platforms, '{}'::text[])
         OR v_merged_accounts IS DISTINCT FROM COALESCE(v_media.social_account_ids, '{}'::text[]) THEN
        UPDATE public.media_files
        SET platforms = v_merged_platforms,
            social_account_ids = v_merged_accounts
        WHERE id = v_media.id
          AND user_id = p_user_id
          AND current_object_version = v_target_version
          AND retention_state IS DISTINCT FROM 'deleting';
        GET DIAGNOSTICS v_updated = ROW_COUNT;
        IF v_updated <> 1 THEN
          v_refusal := 'stale';
          EXIT outing_621;
        END IF;
      END IF;

      -- Only live ready provider evidence at this exact version counts;
      -- missing metadata on a legacy row defaults to [].
      SELECT COALESCE(array_agg(p.provider ORDER BY p.provider), '{}'::text[])
      INTO v_stored_in
      FROM public.media_file_providers p
      WHERE p.media_file_id = v_media.id
        AND p.object_version = v_target_version
        AND p.status = 'ready'
        AND p.deleted_at IS NULL;

      v_claim_id := gen_random_uuid();
      v_completed_at := clock_timestamp();
      INSERT INTO public.media_upload_idempotency_keys
        (user_id, idempotency_key, fingerprint, claim_id, status,
         media_file_id, object_version, stored_in, partial,
         created_at, updated_at, completed_at, expires_at)
      VALUES
        (p_user_id, p_key, p_fingerprint, v_claim_id, 'completed',
         v_media.id, v_target_version, v_stored_in, false,
         v_completed_at, v_completed_at, v_completed_at, v_completed_at + interval '5 minutes');

      RETURN jsonb_build_object(
        'kind', 'replay',
        'mediaFileId', v_media.id,
        'objectVersion', v_target_version,
        'url', v_media.file_path,
        'publicId', v_media.cloudinary_public_id,
        'storedIn', to_jsonb(v_stored_in),
        'partial', false
      );
    END IF;

    -- finish without a receipt: missing claim, never an insert.
    v_refusal := 'conflict';
    EXIT outing_621;
  END IF;

  -- 6. A receipt exists. A different fingerprint always conflicts.
  IF v_receipt.fingerprint IS DISTINCT FROM p_fingerprint THEN
    v_refusal := 'conflict';
    EXIT outing_621;
  END IF;

  -- 7. A completed receipt must verify the exact claim id on every finish
  --    (wrong or missing claim is a refusal with no replay or association
  --    write); a correct claim or any non-finish action falls through to
  --    the replay path below.
  IF p_action = 'finish' THEN
    v_given_claim := NULL;
    IF p_payload ? 'claimId' AND jsonb_typeof(p_payload->'claimId') = 'string' THEN
      BEGIN
        v_given_claim := (p_payload->>'claimId')::uuid;
      EXCEPTION WHEN others THEN
        v_given_claim := NULL;
      END;
    END IF;
    IF v_given_claim IS NULL OR v_given_claim IS DISTINCT FROM v_receipt.claim_id THEN
      v_refusal := 'conflict';
      EXIT outing_621;
    END IF;
  END IF;

  -- 7b. Pending receipt: only finish with its exact claim may proceed.
  IF v_receipt.status = 'pending' THEN
    IF p_action <> 'finish' THEN
      v_refusal := 'busy';
      EXIT outing_621;
    END IF;

    -- Validate partial.
    IF p_payload ? 'partial' AND jsonb_typeof(p_payload->'partial') <> 'null' THEN
      IF jsonb_typeof(p_payload->'partial') <> 'boolean' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_partial := (p_payload->>'partial')::boolean;
    ELSE
      v_partial := false;
    END IF;

    -- Validate media: only known insert fields, never owner/associations/id/
    -- version/retention/created_at.
    v_media_payload := p_payload->'media';
    IF v_media_payload IS NULL OR jsonb_typeof(v_media_payload) <> 'object' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM jsonb_object_keys(v_media_payload) AS k
      WHERE k NOT IN ('file_path', 'file_type', 'file_size', 'mime_type',
                      'storage_bucket', 'cloudinary_public_id', 'upload_date',
                      'folder_path', 'metadata')
    ) THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF jsonb_typeof(v_media_payload->'file_path') IS DISTINCT FROM 'string'
       OR btrim(v_media_payload->>'file_path') = '' THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF jsonb_typeof(v_media_payload->'file_type') IS DISTINCT FROM 'string'
       OR (v_media_payload->>'file_type') NOT IN ('image', 'video', 'audio', 'document') THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    IF v_media_payload ? 'file_size' AND jsonb_typeof(v_media_payload->'file_size') <> 'null' THEN
      IF jsonb_typeof(v_media_payload->'file_size') <> 'number'
         OR (v_media_payload->>'file_size') !~ '^[0-9]{1,12}$' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
    END IF;
    IF v_media_payload ? 'metadata'
       AND jsonb_typeof(v_media_payload->'metadata') NOT IN ('object', 'null') THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    FOREACH v_val IN ARRAY ARRAY['mime_type', 'storage_bucket', 'cloudinary_public_id',
                                 'upload_date', 'folder_path'] LOOP
      IF v_media_payload ? v_val THEN
        IF jsonb_typeof(v_media_payload->v_val) NOT IN ('string', 'null') THEN
          RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END LOOP;
    BEGIN
      v_media_ins := jsonb_populate_record(NULL::public.media_files, v_media_payload);
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END;

    -- Validate providers: non-empty array, unique known provider, ready or
    -- failed, non-empty object key, ready needs a delivery URL, at least one
    -- ready.
    IF NOT (p_payload ? 'providers')
       OR jsonb_typeof(p_payload->'providers') <> 'array'
       OR jsonb_array_length(p_payload->'providers') = 0 THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;
    FOR v_idx IN 0 .. jsonb_array_length(p_payload->'providers') - 1 LOOP
      v_prov := p_payload->'providers'->v_idx;
      IF jsonb_typeof(v_prov) <> 'object' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF jsonb_typeof(v_prov->'provider') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_provider := v_prov->>'provider';
      IF v_provider NOT IN ('cloudinary', 'openinary') THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF v_provider = ANY (v_seen) THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_seen := array_append(v_seen, v_provider);
      IF jsonb_typeof(v_prov->'status') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      v_pstatus := v_prov->>'status';
      IF v_pstatus NOT IN ('ready', 'failed') THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF jsonb_typeof(v_prov->'object_key') IS DISTINCT FROM 'string'
         OR btrim(v_prov->>'object_key') = '' THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF v_pstatus = 'ready' THEN
        IF jsonb_typeof(v_prov->'delivery_url') IS DISTINCT FROM 'string'
           OR btrim(v_prov->>'delivery_url') = '' THEN
          RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
        END IF;
      ELSIF v_prov ? 'delivery_url' AND jsonb_typeof(v_prov->'delivery_url') NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
      END IF;
      IF v_prov ? 'bytes' AND jsonb_typeof(v_prov->'bytes') <> 'null' THEN
        IF jsonb_typeof(v_prov->'bytes') <> 'number'
           OR (v_prov->>'bytes') !~ '^[0-9]{1,18}$' THEN
          RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
        END IF;
      END IF;
      IF v_prov ? 'mime_type' AND jsonb_typeof(v_prov->'mime_type') <> 'null' THEN
        IF jsonb_typeof(v_prov->'mime_type') <> 'string' THEN
          RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
        END IF;
      END IF;
      IF v_pstatus = 'ready' THEN
        v_ready := array_append(v_ready, v_provider);
      END IF;
    END LOOP;
    IF cardinality(v_ready) = 0 THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_INVALID_INPUT' USING ERRCODE = 'P0001';
    END IF;

    -- Insert media (owner, version 1, associations explicit; quota and
    -- evidence triggers fire), its provider rows and the completion
    -- atomically. Any failure aborts the whole statement, leaving the
    -- pending claim blocked for reconciliation.
    INSERT INTO public.media_files (
      user_id, current_object_version, file_path, file_type, file_size,
      mime_type, storage_bucket, cloudinary_public_id, upload_date,
      folder_path, metadata, platforms, social_account_ids)
    VALUES (
      p_user_id, 1, v_media_ins.file_path, v_media_ins.file_type,
      v_media_ins.file_size, v_media_ins.mime_type,
      COALESCE(v_media_ins.storage_bucket, 'media'),
      v_media_ins.cloudinary_public_id,
      COALESCE(v_media_ins.upload_date, CURRENT_DATE),
      COALESCE(v_media_ins.folder_path, '/'),
      v_media_ins.metadata, v_platforms, v_accounts)
    RETURNING * INTO v_media;
    v_media_id := v_media.id;

    FOR v_idx IN 0 .. jsonb_array_length(p_payload->'providers') - 1 LOOP
      v_prov := p_payload->'providers'->v_idx;
      INSERT INTO public.media_file_providers
        (media_file_id, provider, object_version, object_key, status,
         delivery_url, bytes, mime_type, error)
      VALUES (
        v_media_id,
        v_prov->>'provider',
        1,
        v_prov->>'object_key',
        v_prov->>'status',
        CASE WHEN jsonb_typeof(v_prov->'delivery_url') = 'string'
             THEN v_prov->>'delivery_url' ELSE NULL END,
        CASE WHEN jsonb_typeof(v_prov->'bytes') = 'number'
             THEN (v_prov->>'bytes')::bigint ELSE NULL END,
        CASE WHEN jsonb_typeof(v_prov->'mime_type') = 'string'
             THEN v_prov->>'mime_type' ELSE NULL END,
        CASE WHEN v_prov->>'status' = 'failed'
             THEN 'PROVIDER_UPLOAD_FAILED' ELSE NULL END
      );
    END LOOP;

    v_completed_at := clock_timestamp();
    UPDATE public.media_upload_idempotency_keys
    SET status = 'completed',
        media_file_id = v_media_id,
        object_version = 1,
        stored_in = v_ready,
        partial = v_partial,
        completed_at = v_completed_at,
        expires_at = v_completed_at + interval '5 minutes',
        updated_at = v_completed_at
    WHERE user_id = p_user_id
      AND idempotency_key = p_key
      AND status = 'pending'
      AND claim_id = v_receipt.claim_id;
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      RAISE EXCEPTION 'MEDIA_UPLOAD_KEY_COMPLETION_CONFLICT' USING ERRCODE = 'P0001';
    END IF;

    RETURN jsonb_build_object(
      'kind', 'completed',
      'mediaFileId', v_media_id,
      'objectVersion', 1,
      'url', v_media.file_path,
      'publicId', v_media.cloudinary_public_id,
      'storedIn', to_jsonb(v_ready),
      'partial', v_partial
    );
  END IF;

  -- 8. Completed receipt: replay only after locking the live media row and
  --    verifying owner, exact version and retention; otherwise stale. Stale
  --    media is refused even when allowObjectChanged was supplied.
  SELECT * INTO v_media
  FROM public.media_files m
  WHERE m.id = v_receipt.media_file_id AND m.user_id = p_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    v_refusal := 'stale';
    EXIT outing_621;
  END IF;
  IF v_media.retention_state IS NOT DISTINCT FROM 'deleting'
     OR v_media.current_object_version IS DISTINCT FROM v_receipt.object_version THEN
    v_refusal := 'stale';
    EXIT outing_621;
  END IF;

  v_merged_platforms := COALESCE(v_media.platforms, '{}'::text[]);
  FOREACH v_val IN ARRAY v_platforms LOOP
    IF NOT (v_val = ANY (v_merged_platforms)) THEN
      v_merged_platforms := array_append(v_merged_platforms, v_val);
    END IF;
  END LOOP;
  v_merged_accounts := COALESCE(v_media.social_account_ids, '{}'::text[]);
  FOREACH v_val IN ARRAY v_accounts LOOP
    IF NOT (v_val = ANY (v_merged_accounts)) THEN
      v_merged_accounts := array_append(v_merged_accounts, v_val);
    END IF;
  END LOOP;
  IF v_merged_platforms IS DISTINCT FROM COALESCE(v_media.platforms, '{}'::text[])
     OR v_merged_accounts IS DISTINCT FROM COALESCE(v_media.social_account_ids, '{}'::text[]) THEN
    UPDATE public.media_files
    SET platforms = v_merged_platforms,
        social_account_ids = v_merged_accounts
    WHERE id = v_media.id
      AND user_id = p_user_id
      AND current_object_version = v_receipt.object_version
      AND retention_state IS DISTINCT FROM 'deleting';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      v_refusal := 'stale';
      EXIT outing_621;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'kind', 'replay',
    'mediaFileId', v_media.id,
    'objectVersion', v_receipt.object_version,
    'url', v_media.file_path,
    'publicId', v_media.cloudinary_public_id,
    'storedIn', to_jsonb(v_receipt.stored_in),
    'partial', v_receipt.partial
  );
  END outing_621;

  -- 9. One sanitized refusal log per refused call: fixed message, fixed
  --    metadata (reason and action only), no key, fingerprint, claim id, URL
  --    or payload. Successful outcomes return earlier and never log.
  INSERT INTO public.system_logs
    (level, category, source, message, user_id, metadata)
  VALUES
    ('warn', 'media', 'media_upload_key_621',
     'Media upload key request refused',
     p_user_id,
     jsonb_build_object('reason', v_refusal, 'action', p_action));
  RETURN jsonb_build_object('kind', v_refusal);
END;
$$;

COMMENT ON FUNCTION public.media_upload_key_621(uuid, text, text, text, jsonb) IS
  'Service-only keyed media upload ledger RPC (#621): lookup, bind, claim and '
  'finish for (owner, key) under one transaction advisory lock. Atomically '
  'claims before provider writes, commits media + final providers + receipt '
  'together for a matching claim, replays a completed receipt only against the '
  'live exact version and owner, expires completed receipts after five minutes '
  'and never releases pending claims on a timer.';

REVOKE ALL ON FUNCTION public.media_upload_key_621(uuid, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_upload_key_621(uuid, text, text, text, jsonb)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
