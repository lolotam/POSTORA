-- #621: the two dblink sessions need committed synthetic owners in a disposable harness.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
SET statement_timeout = '30s';

DO $$
BEGIN
  IF current_database() !~ '^[a-z][a-z0-9_]*_harness$' OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_database d
    WHERE d.datname = current_database()
      AND pg_catalog.shobj_description(d.oid, 'pg_database')
          ~ $re$\Apostora_disposable_harness(:[A-Za-z0-9_-]+)?\Z$re$
  ) THEN
    RAISE EXCEPTION 'This suite requires a marked disposable harness database';
  END IF;
  ASSERT to_regprocedure('public.media_upload_key_621(uuid,text,text,text,jsonb)') IS NOT NULL,
    '#621 media upload key RPC is missing';
  ASSERT to_regclass('public.media_upload_idempotency_keys') IS NOT NULL,
    '#621 media upload key ledger is missing';
END $$;

CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
BEGIN;
CREATE TEMP TABLE upload621_fixture AS
SELECT gen_random_uuid() AS owner_a, gen_random_uuid() AS owner_b,
       gen_random_uuid() AS account_a, gen_random_uuid() AS account_b,
       gen_random_uuid()::text AS upload_key, repeat('a', 64) AS fingerprint;

INSERT INTO auth.users (id, email)
SELECT u, 'upload621-' || u || '@example.invalid'
FROM upload621_fixture f CROSS JOIN LATERAL (VALUES (f.owner_a), (f.owner_b)) owners(u);

INSERT INTO public.social_accounts (id, user_id, platform, platform_user_id, access_token)
SELECT a, u, 'tiktok', a::text, 'fixture-only'
FROM upload621_fixture f CROSS JOIN LATERAL
  (VALUES (f.account_a, f.owner_a), (f.account_b, f.owner_b)) accounts(a, u);

UPDATE public.user_quotas SET max_media_uploads_per_day = 1
WHERE user_id = (SELECT owner_a FROM upload621_fixture);
COMMIT;

CREATE FUNCTION pg_temp.upload621_refuse_provider() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.object_key = TG_ARGV[0] THEN
    RAISE EXCEPTION 'Synthetic provider insert failure' USING ERRCODE = 'P0621';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION pg_temp.upload621_log_ids(p_owner uuid) RETURNS uuid[] LANGUAGE sql AS $$
  SELECT ARRAY(SELECT id FROM public.system_logs
               WHERE user_id = p_owner AND source = 'media_upload_key_621');
$$;

CREATE FUNCTION pg_temp.upload621_assert_refusal_log(
  p_owner uuid, p_action text, p_kind text, p_prior_ids uuid[], p_private_values text[]
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_count bigint;
  v_sanitized_count bigint;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE l.category = 'media' AND l.level = 'warn'
    AND l.metadata = jsonb_build_object('reason', p_kind, 'action', p_action)
    AND l.message !~* '(https?://|[{}])'
    AND NOT EXISTS (
      SELECT 1 FROM unnest(p_private_values) AS private(value)
      WHERE private.value <> '' AND strpos(lower(l.message), lower(private.value)) > 0
    ))
  INTO v_count, v_sanitized_count
  FROM public.system_logs l
  WHERE l.user_id = p_owner AND l.source = 'media_upload_key_621' AND l.id <> ALL(p_prior_ids);
  ASSERT v_count = 1 AND v_sanitized_count = 1,
    format('%s %s must add exactly one sanitized refusal log for the owner (found %s, sanitized %s)',
      p_action, p_kind, v_count, v_sanitized_count);
END $$;

CREATE FUNCTION pg_temp.upload621_call_refusal(
  p_owner uuid, p_key text, p_fingerprint text, p_action text, p_payload jsonb, p_kind text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_prior_ids uuid[] := pg_temp.upload621_log_ids(p_owner);
  v_receipt_claim uuid;
  v_receipt_fingerprint text;
  v_result jsonb;
BEGIN
  SELECT claim_id, fingerprint INTO v_receipt_claim, v_receipt_fingerprint
  FROM public.media_upload_idempotency_keys WHERE user_id = p_owner AND idempotency_key = p_key;
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(p_owner, p_key, p_fingerprint, p_action, p_payload);
  RESET ROLE;
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM p_kind,
    format('%s must return %s', p_action, p_kind);
  PERFORM pg_temp.upload621_assert_refusal_log(p_owner, p_action, p_kind, v_prior_ids,
    ARRAY[p_key, p_fingerprint, v_receipt_fingerprint, v_receipt_claim::text, p_payload ->> 'claimId']);
  RETURN v_result;
END $$;

BEGIN ISOLATION LEVEL READ COMMITTED;
DO $$
DECLARE
  f pg_temp.upload621_fixture%ROWTYPE;
  v_empty constant jsonb := '{"platforms":[],"socialAccountIds":[]}';
  v_socket text := btrim(split_part(current_setting('unix_socket_directories'), ',', 1));
  v_dsn text;
  v_app text := CASE WHEN starts_with(current_setting('application_name'), 'dbh_')
    THEN left(current_setting('application_name'), 48) ELSE 'media_upload' END || '_621_' || pg_backend_pid();
  v_connection text;
  v_call text;
  v_holder integer;
  v_contender integer;
  v_sent integer;
  v_deadline timestamptz;
  v_claim jsonb;
  v_result jsonb;
  v_payload jsonb;
  v_public_id text;
  v_url text;
  v_media_id uuid;
  v_prior_log_ids uuid[];
  v_before_finish timestamptz;
  v_completed_result jsonb;
  v_receipt_before jsonb;
  v_platforms_before text[];
  v_accounts_before text[];
  v_bad_payload jsonb;
BEGIN
  SELECT * INTO STRICT f FROM pg_temp.upload621_fixture;
  ASSERT v_socket <> '', 'The isolated harness requires a local Unix socket for dblink';
  v_dsn := format('dbname=%s user=%s port=%s host=%s connect_timeout=5',
    current_database(), current_user, current_setting('port'), v_socket);
  v_call := format('SELECT public.media_upload_key_621(%L, %L, %L, ''claim'', %L)',
    f.owner_a, f.upload_key, f.fingerprint, v_empty);
  FOREACH v_connection IN ARRAY ARRAY['upload621_a', 'upload621_b'] LOOP
    PERFORM extensions.dblink_connect(v_connection, v_dsn || ' application_name=' || v_app || v_connection);
    PERFORM extensions.dblink_exec(v_connection, 'SET statement_timeout = ''30s''');
    PERFORM extensions.dblink_exec(v_connection, 'SET default_transaction_isolation = ''read committed''');
    PERFORM extensions.dblink_exec(v_connection, 'SET ROLE service_role');
  END LOOP;
  SELECT pid INTO STRICT v_holder FROM extensions.dblink('upload621_a', 'SELECT pg_backend_pid()') AS t(pid integer);
  SELECT pid INTO STRICT v_contender FROM extensions.dblink('upload621_b', 'SELECT pg_backend_pid()') AS t(pid integer);

  PERFORM extensions.dblink_exec('upload621_a', 'BEGIN');
  SELECT result INTO STRICT v_claim FROM extensions.dblink('upload621_a', v_call) AS t(result jsonb);
  ASSERT v_claim ->> 'kind' IS NOT DISTINCT FROM 'claimed' AND (v_claim ->> 'claimId')::uuid IS NOT NULL,
    'First claim must reserve the key';
  v_prior_log_ids := pg_temp.upload621_log_ids(f.owner_a);
  v_sent := extensions.dblink_send_query('upload621_b', v_call);
  ASSERT v_sent = 1, 'Could not start the concurrent claim';
  v_deadline := clock_timestamp() + interval '10 seconds';
  WHILE NOT (v_holder = ANY(pg_blocking_pids(v_contender))) LOOP
    IF extensions.dblink_is_busy('upload621_b') = 0 OR clock_timestamp() >= v_deadline THEN
      RAISE EXCEPTION 'Concurrent same-key claim did not wait for the uncommitted winner';
    END IF;
    PERFORM pg_sleep(0.01);
  END LOOP;
  ASSERT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
                 WHERE pid = v_contender AND locktype = 'advisory' AND NOT granted),
    'Same-key claims must use a transaction advisory lock';
  PERFORM extensions.dblink_exec('upload621_a', 'COMMIT');
  SELECT result INTO STRICT v_result FROM extensions.dblink_get_result('upload621_b') AS t(result jsonb);
  PERFORM 1 FROM extensions.dblink_get_result('upload621_b') AS t(result jsonb);
  PERFORM extensions.dblink_disconnect('upload621_b');
  PERFORM extensions.dblink_disconnect('upload621_a');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'busy', 'The second claim must not win';
  PERFORM pg_temp.upload621_assert_refusal_log(f.owner_a, 'claim', 'busy', v_prior_log_ids,
    ARRAY[f.upload_key, f.fingerprint, v_claim ->> 'claimId']);
  ASSERT (SELECT count(*) FROM public.media_upload_idempotency_keys WHERE user_id = f.owner_a) = 1
    AND EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                WHERE user_id = f.owner_a AND idempotency_key = f.upload_key AND status = 'pending'
                  AND claim_id = (v_claim ->> 'claimId')::uuid),
    'The race must leave exactly one durable pending claim';

  v_public_id := 'fixture621/' || f.upload_key;
  v_url := 'https://media.example.invalid/' || v_public_id || '.jpg';
  v_payload := jsonb_build_object(
    'claimId', v_claim ->> 'claimId', 'partial', true, 'platforms', ARRAY['facebook'],
    'socialAccountIds', '[]'::jsonb,
    'media', jsonb_build_object('file_path', v_url, 'file_type', 'image', 'file_size', 128,
      'mime_type', 'image/jpeg', 'storage_bucket', 'cloudinary', 'cloudinary_public_id', v_public_id,
      'metadata', jsonb_build_object('kind', 'image', 'idempotency_key', f.upload_key)),
    'providers', jsonb_build_array(
      jsonb_build_object('provider', 'cloudinary', 'object_key', v_public_id, 'status', 'ready',
        'delivery_url', v_url, 'bytes', 128, 'mime_type', 'image/jpeg'),
      jsonb_build_object('provider', 'openinary', 'object_key', v_public_id || '.jpg', 'status', 'failed',
        'delivery_url', NULL::text, 'bytes', 128, 'mime_type', 'image/jpeg')));

  v_result := pg_temp.upload621_call_refusal(f.owner_a, f.upload_key, f.fingerprint, 'finish',
    v_payload || jsonb_build_object('claimId', gen_random_uuid()), 'conflict');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'conflict', 'A different claim cannot finish';
  ASSERT NOT EXISTS (SELECT 1 FROM public.media_files WHERE user_id = f.owner_a),
    'A refused finish cannot write media';

  EXECUTE format('CREATE TRIGGER upload621_refuse_provider BEFORE INSERT ON public.media_file_providers
    FOR EACH ROW EXECUTE FUNCTION pg_temp.upload621_refuse_provider(%L)', v_public_id || '.jpg');
  SET LOCAL ROLE service_role;
  v_result := NULL;
  BEGIN
    v_result := public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'finish', v_payload);
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;
  RESET ROLE;
  ASSERT (v_result ->> 'kind') IS DISTINCT FROM 'completed'
    AND NOT EXISTS (SELECT 1 FROM public.media_files WHERE user_id = f.owner_a)
    AND NOT EXISTS (SELECT 1 FROM public.media_file_providers WHERE object_key IN (v_public_id, v_public_id || '.jpg'))
    AND EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                WHERE user_id = f.owner_a AND idempotency_key = f.upload_key AND status = 'pending'
                  AND claim_id = (v_claim ->> 'claimId')::uuid)
    AND (SELECT media_uploads_today FROM public.user_quotas WHERE user_id = f.owner_a) = 0,
    'A provider insert failure must leave the original pending claim and no media, provider or quota write';
  DROP TRIGGER upload621_refuse_provider ON public.media_file_providers;

  SET LOCAL ROLE service_role;
  v_before_finish := clock_timestamp();
  v_result := public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'finish', v_payload);
  RESET ROLE;
  v_completed_result := v_result;
  v_media_id := (v_result ->> 'mediaFileId')::uuid;
  ASSERT v_result @> jsonb_build_object('kind', 'completed', 'objectVersion', 1,
    'url', v_url, 'publicId', v_public_id, 'partial', true)
    AND v_result -> 'storedIn' = '["cloudinary"]'::jsonb AND v_media_id IS NOT NULL,
    'Finish must return only the ready provider and the exact original media identity';
  ASSERT (SELECT count(*) FROM public.media_files WHERE user_id = f.owner_a) = 1
    AND EXISTS (SELECT 1 FROM public.media_files WHERE id = v_media_id AND user_id = f.owner_a
                AND current_object_version = 1 AND retention_state IS NULL AND file_path = v_url)
    AND (SELECT count(*) FROM public.media_file_providers WHERE media_file_id = v_media_id) = 2
    AND EXISTS (SELECT 1 FROM public.media_file_providers WHERE media_file_id = v_media_id
                AND provider = 'cloudinary' AND status = 'ready' AND object_version = 1 AND delivery_url = v_url)
    AND EXISTS (SELECT 1 FROM public.media_file_providers WHERE media_file_id = v_media_id
                AND provider = 'openinary' AND status = 'failed' AND object_version = 1)
    AND EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                WHERE user_id = f.owner_a AND idempotency_key = f.upload_key AND status = 'completed'
                  AND media_file_id = v_media_id AND object_version = 1 AND stored_in = ARRAY['cloudinary'] AND partial
                  AND completed_at >= v_before_finish AND expires_at = completed_at + interval '5 minutes'),
    'One versioned media row, its two final provider rows and a five-minute receipt must persist together';

  SELECT to_jsonb(r) INTO STRICT v_receipt_before FROM public.media_upload_idempotency_keys r
  WHERE r.user_id = f.owner_a AND r.idempotency_key = f.upload_key;
  SELECT platforms, social_account_ids INTO STRICT v_platforms_before, v_accounts_before
  FROM public.media_files WHERE id = v_media_id;
  FOREACH v_bad_payload IN ARRAY ARRAY[
    v_payload || jsonb_build_object('claimId', gen_random_uuid()), v_payload - 'claimId'
  ] LOOP
    v_bad_payload := v_bad_payload || jsonb_build_object(
      'platforms', ARRAY['tiktok'], 'socialAccountIds', ARRAY[f.account_a::text]);
    PERFORM pg_temp.upload621_call_refusal(f.owner_a, f.upload_key, f.fingerprint, 'finish', v_bad_payload, 'conflict');
    ASSERT EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys r
                   WHERE r.user_id = f.owner_a AND r.idempotency_key = f.upload_key
                     AND to_jsonb(r) = v_receipt_before)
      AND EXISTS (SELECT 1 FROM public.media_files WHERE id = v_media_id
                  AND platforms IS NOT DISTINCT FROM v_platforms_before
                  AND social_account_ids IS NOT DISTINCT FROM v_accounts_before),
      'A refused finish after completion must not change its receipt or media associations';
  END LOOP;
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'finish', v_payload);
  RESET ROLE;
  ASSERT v_result IS NOT DISTINCT FROM (v_completed_result || jsonb_build_object('kind', 'replay')),
    'Finish after completion with the original claim must replay the original result';
END $$;
COMMIT;

BEGIN;
DO $$
DECLARE
  f pg_temp.upload621_fixture%ROWTYPE;
  v_empty constant jsonb := '{"platforms":[],"socialAccountIds":[]}';
  v_alias constant text := 'alias-621';
  v_pending constant text := 'pending-621';
  v_result jsonb;
  v_media public.media_files%ROWTYPE;
  v_other_media uuid;
  v_bind jsonb;
  v_role text;
  v_timestamp text;
  v_before_bind timestamptz;
  v_age text := 'completed_at = completed_at - interval ''10 minutes'', expires_at = expires_at - interval ''10 minutes''';
  v_refused boolean := false;
BEGIN
  SELECT * INTO STRICT f FROM pg_temp.upload621_fixture;
  SELECT * INTO STRICT v_media FROM public.media_files WHERE user_id = f.owner_a;
  v_bind := v_empty || jsonb_build_object('mediaFileId', v_media.id, 'objectVersion', 1);

  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'lookup', v_empty);
  ASSERT v_result @> jsonb_build_object('kind', 'replay', 'mediaFileId', v_media.id, 'objectVersion', 1,
    'url', v_media.file_path, 'publicId', v_media.cloudinary_public_id, 'partial', true)
    AND v_result -> 'storedIn' = '["cloudinary"]'::jsonb,
    'Lookup after a lost finish response must replay the committed result';
  RESET ROLE;
  v_result := pg_temp.upload621_call_refusal(f.owner_a, f.upload_key, repeat('b', 64), 'claim', v_empty, 'conflict');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'conflict', 'A changed fingerprint must conflict';
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_b, f.upload_key, f.fingerprint, 'lookup', v_empty);
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'miss', 'The same key must not expose another owner receipt';
  RESET ROLE;
  v_result := pg_temp.upload621_call_refusal(f.owner_b, f.upload_key, f.fingerprint, 'bind', v_bind, 'stale');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'stale', 'Bind must refuse a different owner even without associations';
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_b, f.upload_key, f.fingerprint, 'claim', v_empty);
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'claimed', 'The same key must be claimable by another owner';

  BEGIN
    PERFORM public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'lookup',
      v_empty || jsonb_build_object('socialAccountIds', ARRAY[f.account_b::text]));
  EXCEPTION WHEN OTHERS THEN
    v_refused := true;
  END;
  ASSERT v_refused, 'Replay must reject a foreign social account';

  v_before_bind := clock_timestamp();
  v_result := public.media_upload_key_621(f.owner_a, v_alias, f.fingerprint, 'bind',
    v_bind || jsonb_build_object('platforms', ARRAY['facebook', 'tiktok'], 'socialAccountIds', ARRAY[f.account_a::text]));
  ASSERT v_result @> jsonb_build_object('kind', 'replay', 'mediaFileId', v_media.id, 'objectVersion', 1),
    'The second key must bind to the same committed media';
  v_result := public.media_upload_key_621(f.owner_a, v_alias, f.fingerprint, 'lookup', v_empty);
  ASSERT v_result @> jsonb_build_object('kind', 'replay', 'mediaFileId', v_media.id, 'objectVersion', 1),
    'The alias must be durable and independently replayable';
  RESET ROLE;
  ASSERT EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                 WHERE user_id = f.owner_a AND idempotency_key = v_alias AND status = 'completed'
                   AND completed_at >= v_before_bind AND expires_at = completed_at + interval '5 minutes'),
    'Bind must anchor the five-minute receipt to completion, not the transaction start';
  ASSERT (SELECT count(*) FROM public.media_upload_idempotency_keys
          WHERE user_id = f.owner_a AND media_file_id = v_media.id AND status = 'completed') = 2
    AND (SELECT count(*) FROM public.media_files WHERE user_id = f.owner_a) = 1
    AND (SELECT count(*) FROM public.media_file_providers WHERE media_file_id = v_media.id) = 2
    AND (SELECT media_uploads_today FROM public.user_quotas WHERE user_id = f.owner_a) = 1
    AND EXISTS (SELECT 1 FROM public.media_files WHERE id = v_media.id
                AND metadata IS NOT DISTINCT FROM v_media.metadata
                AND metadata ->> 'idempotency_key' = f.upload_key
                AND platforms @> ARRAY['facebook', 'tiktok'] AND cardinality(platforms) = 2
                AND social_account_ids = ARRAY[f.account_a::text]),
    'Replay and alias must keep the original scalar key, merge associations and avoid another quota charge';

  UPDATE public.media_files SET retention_state = 'deleting', retention_claimed_at = now() WHERE id = v_media.id;
  v_result := pg_temp.upload621_call_refusal(f.owner_a, f.upload_key, f.fingerprint, 'lookup', v_empty, 'stale');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'stale', 'Replay must refuse a deleting object';
  v_result := pg_temp.upload621_call_refusal(f.owner_a, 'deleting-621', f.fingerprint, 'bind', v_bind, 'stale');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'stale', 'Bind must refuse a deleting object without associations';

  UPDATE public.media_files SET current_object_version = 2, retention_state = NULL, retention_claimed_at = NULL,
    file_path = 'https://media.example.invalid/replaced-621/' || f.upload_key WHERE id = v_media.id;
  v_result := pg_temp.upload621_call_refusal(f.owner_a, v_alias, f.fingerprint, 'lookup', v_empty, 'stale');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'stale', 'A receipt must never replay replacement bytes';
  v_result := pg_temp.upload621_call_refusal(f.owner_a, 'replaced-621', f.fingerprint, 'bind', v_bind, 'stale');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'stale', 'Bind must refuse an obsolete version without associations';
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_a, v_pending, f.fingerprint, 'claim', v_empty);
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'claimed', 'TTL fixture requires a separate pending key';
  RESET ROLE;

  INSERT INTO public.media_files (user_id, file_type, file_path)
  VALUES (f.owner_b, 'image', 'fixture621/' || f.owner_b || '.jpg') RETURNING id INTO v_other_media;
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_b, v_alias, f.fingerprint, 'bind',
    v_empty || jsonb_build_object('mediaFileId', v_other_media, 'objectVersion', 1));
  ASSERT v_result @> jsonb_build_object('kind', 'replay', 'mediaFileId', v_other_media, 'storedIn', '[]'::jsonb),
    'A legacy bind without provider evidence must not invent a successful upload';
  RESET ROLE;

  -- Age the fixture clock fields without assuming that pending claims have a timestamp.
  FOR v_timestamp IN SELECT attname FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.media_upload_idempotency_keys'::regclass AND NOT attisdropped
      AND attname IN ('created_at', 'claimed_at', 'updated_at') AND attgenerated = ''
  LOOP
    v_age := v_age || format(', %1$I = %1$I - interval ''10 minutes''', v_timestamp);
  END LOOP;
  EXECUTE 'UPDATE public.media_upload_idempotency_keys SET ' || v_age ||
    ' WHERE (user_id, idempotency_key) IN (($1, $2), ($1, $3), ($4, $5))'
    USING f.owner_a, f.upload_key, v_pending, f.owner_b, v_alias;
  SET LOCAL ROLE service_role;
  v_result := public.media_upload_key_621(f.owner_a, f.upload_key, f.fingerprint, 'lookup', v_empty);
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'miss', 'An expired completed key must miss even when the version changed';
  RESET ROLE;
  v_result := pg_temp.upload621_call_refusal(f.owner_a, v_pending, f.fingerprint, 'claim', v_empty, 'busy');
  ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'busy', 'TTL cleanup must not reclaim a pending request';
  ASSERT NOT EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                     WHERE user_id = f.owner_a AND idempotency_key = f.upload_key)
    AND EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                WHERE user_id = f.owner_a AND idempotency_key = v_alias AND status = 'completed')
    AND EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys
                WHERE user_id = f.owner_b AND idempotency_key = v_alias AND status = 'completed' AND expires_at < now()),
    'TTL cleanup must preserve fresh receipts and leave expired receipts of another owner alone';

  ASSERT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.media_upload_idempotency_keys'::regclass)
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'public.media_upload_idempotency_keys'::regclass)
    AND (SELECT NOT prosecdef FROM pg_catalog.pg_proc
         WHERE oid = 'public.media_upload_key_621(uuid,text,text,text,jsonb)'::regprocedure),
    'The service-only ledger requires RLS without policies and a security-invoker RPC';
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    ASSERT NOT has_function_privilege(v_role, 'public.media_upload_key_621(uuid,text,text,text,jsonb)', 'EXECUTE')
      AND NOT has_any_column_privilege(v_role, 'public.media_upload_idempotency_keys', 'SELECT,INSERT,UPDATE,REFERENCES')
      AND NOT has_table_privilege(v_role, 'public.media_upload_idempotency_keys', 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'),
      format('%s must have no access to the ledger or RPC', v_role);
  END LOOP;

  DECLARE
    v_case record;
    v_key text;
    v_object_key text;
    v_url text;
    v_claim jsonb;
  BEGIN
    UPDATE public.user_quotas SET max_media_uploads_per_day = 3 WHERE user_id = f.owner_b;
    FOR v_case IN SELECT * FROM (VALUES
      ('audio', 'audio/mpeg', 'mp3'), ('document', 'application/pdf', 'pdf')
    ) AS kinds(file_type, mime_type, extension) LOOP
      v_key := f.upload_key || '-' || v_case.file_type;
      v_object_key := 'fixture621/' || v_key || '.' || v_case.extension;
      v_url := 'https://media.example.invalid/' || v_object_key;

      SET LOCAL ROLE service_role;
      v_claim := public.media_upload_key_621(f.owner_b, v_key, f.fingerprint, 'claim', v_empty);
      ASSERT v_claim ->> 'kind' IS NOT DISTINCT FROM 'claimed'
        AND (v_claim ->> 'claimId')::uuid IS NOT NULL,
        format('The %s fixture must reserve its upload key', v_case.file_type);
      v_result := public.media_upload_key_621(f.owner_b, v_key, f.fingerprint, 'finish',
        v_empty || jsonb_build_object('claimId', v_claim ->> 'claimId', 'partial', false,
          'media', jsonb_build_object('file_path', v_url, 'file_type', v_case.file_type,
            'file_size', 128, 'mime_type', v_case.mime_type, 'storage_bucket', 'openinary'),
          'providers', jsonb_build_array(jsonb_build_object('provider', 'openinary',
            'object_key', v_object_key, 'status', 'ready', 'delivery_url', v_url,
            'bytes', 128, 'mime_type', v_case.mime_type))));
      RESET ROLE;
      ASSERT v_result ->> 'kind' IS NOT DISTINCT FROM 'completed'
        AND EXISTS (SELECT 1 FROM public.media_files
                    WHERE id = (v_result ->> 'mediaFileId')::uuid AND user_id = f.owner_b
                      AND file_type = v_case.file_type AND mime_type = v_case.mime_type),
        format('Keyed finish must store supported %s media without changing its type', v_case.file_type);
    END LOOP;
  END;

  DELETE FROM public.system_logs WHERE user_id IN (f.owner_a, f.owner_b) AND source = 'media_upload_key_621';
  DELETE FROM public.social_accounts WHERE id IN (f.account_a, f.account_b);
  DELETE FROM auth.users WHERE id IN (f.owner_a, f.owner_b);
  ASSERT NOT EXISTS (SELECT 1 FROM public.media_upload_idempotency_keys WHERE user_id IN (f.owner_a, f.owner_b)),
    'Deleting fixture owners must cascade to their receipts';
END $$;
COMMIT;

\echo '=== media_upload_keys_621: ALL CHECKS PASSED ==='
