-- ============================================================================
-- write_ai_health_catalog_fence.sql
--
-- Proof for 20261205120000_write_ai_health_catalog_fence.sql (Issue #646):
--
--   (a) expected_new inserts new rows and skips conflicts via ON CONFLICT DO NOTHING
--   (b) concurrent admin disable between read and write is NOT overwritten
--       (row stays is_active = false, skipped = 1, freshness stamp not advanced)
--   (c) matching expected_is_active / expected_updated_at updates the row and advances stamp
--   (d) row without control keys is REJECTED (no legacy fallback) and leaves rows untouched
--   (e) expired or unowned lease raises
--   (f) function is not executable by anon or authenticated (service_role only),
--       and legacy public.write_ai_health_catalog remains intact for rollout window
--   (g) incomplete or contradictory fence control keys raise
--   (h) duplicate (provider_id, model_id, auth_method) in batch raises
--   (i) mixed partial batch reports exact inserted/updated/skipped/applied_model_ids
--
-- Run with psql AS A SUPERUSER against a THROWAWAY database with every
-- migration applied. NEVER against production: it writes rows.
--
--   psql "$HARNESS_URL" -v ON_ERROR_STOP=1 \
--     -f supabase/tests/write_ai_health_catalog_fence.sql
-- ============================================================================

\set ON_ERROR_STOP on
\echo '=== write_ai_health_catalog_fence: start ==='

-- ===========================================================================
-- (f) Privileges: anon and authenticated must NOT have EXECUTE; service_role must.
--     Also verify legacy public.write_ai_health_catalog still exists intact.
-- ===========================================================================
\echo '--- (f) privilege surface: service_role only ---'
DO $fence_privs$
BEGIN
  IF has_function_privilege('anon',
    'public.write_ai_health_catalog_fenced(uuid,jsonb,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: anon has EXECUTE on write_ai_health_catalog_fenced';
  END IF;
  IF has_function_privilege('authenticated',
    'public.write_ai_health_catalog_fenced(uuid,jsonb,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: authenticated has EXECUTE on write_ai_health_catalog_fenced';
  END IF;
  IF NOT has_function_privilege('service_role',
    'public.write_ai_health_catalog_fenced(uuid,jsonb,text,timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: service_role lacks EXECUTE on write_ai_health_catalog_fenced';
  END IF;
  IF to_regprocedure('public.write_ai_health_catalog(uuid,jsonb,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'FAIL: legacy public.write_ai_health_catalog was dropped prematurely';
  END IF;
END $fence_privs$;

SET ROLE anon;
DO $fence_anon_call$
BEGIN
  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(gen_random_uuid(), '[]'::jsonb, 'fence-anon-stamp', now());
    RAISE EXCEPTION 'FAIL: anon EXECUTE of write_ai_health_catalog_fenced was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $fence_anon_call$;
RESET ROLE;

SET ROLE authenticated;
DO $fence_auth_call$
BEGIN
  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(gen_random_uuid(), '[]'::jsonb, 'fence-auth-stamp', now());
    RAISE EXCEPTION 'FAIL: authenticated EXECUTE of write_ai_health_catalog_fenced was ACCEPTED';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END $fence_auth_call$;
RESET ROLE;

-- ===========================================================================
-- (a) expected_new inserts a missing row and skips when the key already exists.
-- ===========================================================================
\echo '--- (a) expected_new inserts and skips duplicate conflicts ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_expected_new$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_res jsonb;
  v_now timestamptz := clock_timestamp();
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-new-model',
        'name', 'Fence New Model',
        'description', NULL,
        'capabilities', jsonb_build_array('chat'),
        'context_limit', 128000,
        'cost_per_1m_input_tokens', 1.5,
        'cost_per_1m_output_tokens', 3.0,
        'metadata', jsonb_build_object('source', 'initial'),
        'is_active', true,
        'updated_at', v_now,
        'auth_method', 'api_key',
        'expected_new', true
      )
    ),
    'fence-test-stamp-a',
    v_now
  );
  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 1, 'skipped', 0, 'inserted', 1, 'updated', 0,
    'applied_model_ids', jsonb_build_array('fence-new-model')
  ) THEN
    RAISE EXCEPTION 'FAIL: expected applied=1, skipped=0, inserted=1, updated=0 on new insert, got %', v_res;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.ai_models
    WHERE provider_id = v_provider AND model_id = 'fence-new-model' AND auth_method = 'api_key' AND is_active = true
  ) THEN
    RAISE EXCEPTION 'FAIL: expected_new row was not inserted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.system_settings WHERE key = 'fence-test-stamp-a') THEN
    RAISE EXCEPTION 'FAIL: stamp was not written when skipped = 0';
  END IF;

  -- Duplicate expected_new must DO NOTHING, report skipped=1, and NOT advance stamp-a2.
  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-new-model',
        'name', 'Overwrite Attempt',
        'capabilities', jsonb_build_array('chat'),
        'metadata', jsonb_build_object('source', 'stale'),
        'is_active', false,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_new', true
      )
    ),
    'fence-test-stamp-a2',
    clock_timestamp()
  );
  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 0, 'skipped', 1, 'inserted', 0, 'updated', 0,
    'applied_model_ids', '[]'::jsonb
  ) THEN
    RAISE EXCEPTION 'FAIL: expected applied=0, skipped=1 on duplicate expected_new, got %', v_res;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ai_models
    WHERE provider_id = v_provider AND model_id = 'fence-new-model' AND auth_method = 'api_key'
      AND (name = 'Overwrite Attempt' OR is_active = false)
  ) THEN
    RAISE EXCEPTION 'FAIL: duplicate expected_new overwrote existing row';
  END IF;
  IF EXISTS (SELECT 1 FROM public.system_settings WHERE key = 'fence-test-stamp-a2') THEN
    RAISE EXCEPTION 'FAIL: freshness stamp was written despite skipped = 1';
  END IF;
END $fence_expected_new$;
ROLLBACK;

-- ===========================================================================
-- (b) Concurrent admin disable between read and write is NOT overwritten,
--     returns skipped = 1, and does NOT advance the freshness stamp.
-- ===========================================================================
\echo '--- (b) concurrent admin disable is fenced and does not advance stamp ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_concurrent_disable$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_snapshot_updated timestamptz := now() - interval '10 minutes';
  v_res jsonb;
  v_active boolean;
  v_meta jsonb;
  v_stamp_at text;
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  -- Seed a sync-deactivated row at snapshot time T0, plus an older freshness stamp.
  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-toggle-model' AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-toggle-model', 'Toggle Model', ARRAY['chat'], '{"sync_deactivated":true}'::jsonb, false, v_snapshot_updated, 'api_key');
  INSERT INTO public.system_settings(key, value)
    VALUES ('fence-test-stamp-b', jsonb_build_object('at', '2026-12-01T00:00:00Z'));

  -- Simulate admin manually toggling the model (disabling / clearing sync_deactivated) after sync read.
  UPDATE public.ai_models
     SET is_active = false,
         metadata = '{}'::jsonb
   WHERE provider_id = v_provider AND model_id = 'fence-toggle-model' AND auth_method = 'api_key';

  -- Health sync attempts to re-enable based on its pre-toggle snapshot (is_active=false, updated_at=T0).
  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-toggle-model',
        'name', 'Toggle Model',
        'capabilities', jsonb_build_array('chat'),
        'metadata', jsonb_build_object('sync_deactivated', false),
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_is_active', false,
        'expected_updated_at', v_snapshot_updated
      )
    ),
    'fence-test-stamp-b',
    clock_timestamp()
  );

  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 0, 'skipped', 1, 'inserted', 0, 'updated', 0,
    'applied_model_ids', '[]'::jsonb
  ) THEN
    RAISE EXCEPTION 'FAIL: expected applied=0, skipped=1 on stale snapshot, got %', v_res;
  END IF;

  SELECT is_active, metadata INTO STRICT v_active, v_meta
    FROM public.ai_models
   WHERE provider_id = v_provider AND model_id = 'fence-toggle-model' AND auth_method = 'api_key';
  IF v_active IS DISTINCT FROM false OR v_meta IS DISTINCT FROM '{}'::jsonb THEN
    RAISE EXCEPTION 'FAIL: stale write overwrote manual disable (is_active=%, metadata=%)', v_active, v_meta;
  END IF;

  SELECT value->>'at' INTO STRICT v_stamp_at
    FROM public.system_settings WHERE key = 'fence-test-stamp-b';
  IF v_stamp_at IS DISTINCT FROM '2026-12-01T00:00:00Z' THEN
    RAISE EXCEPTION 'FAIL: freshness stamp advanced despite skipped=1 (got %)', v_stamp_at;
  END IF;

  -- Seed a matching update row to test a 3-way mixed batch (insert + applied update + stale update).
  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-mixed-upd-model' AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-mixed-upd-model', 'Before Mixed', ARRAY['chat'], '{}'::jsonb, true, v_snapshot_updated, 'api_key');

  -- Mixed batch: one valid expected_new insert + one matching update + one stale fenced update -> applied=2 (1 inserted, 1 updated), skipped=1, stamp held back.
  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-mixed-new-model',
        'name', 'Mixed New Model',
        'capabilities', jsonb_build_array('chat'),
        'metadata', '{}'::jsonb,
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_new', true
      ),
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-mixed-upd-model',
        'name', 'After Mixed',
        'capabilities', jsonb_build_array('chat'),
        'metadata', '{}'::jsonb,
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_is_active', true,
        'expected_updated_at', v_snapshot_updated
      ),
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-toggle-model',
        'name', 'Toggle Model',
        'capabilities', jsonb_build_array('chat'),
        'metadata', jsonb_build_object('sync_deactivated', false),
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_is_active', false,
        'expected_updated_at', v_snapshot_updated
      )
    ),
    'fence-test-stamp-b',
    clock_timestamp()
  );
  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 2, 'skipped', 1, 'inserted', 1, 'updated', 1,
    'applied_model_ids', jsonb_build_array('fence-mixed-new-model', 'fence-mixed-upd-model')
  ) THEN
    RAISE EXCEPTION 'FAIL: expected applied=2, skipped=1, inserted=1, updated=1 on mixed batch, got %', v_res;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.ai_models
    WHERE provider_id = v_provider AND model_id = 'fence-mixed-new-model' AND auth_method = 'api_key'
  ) THEN
    RAISE EXCEPTION 'FAIL: mixed batch did not insert valid expected_new row';
  END IF;
  SELECT value->>'at' INTO STRICT v_stamp_at
    FROM public.system_settings WHERE key = 'fence-test-stamp-b';
  IF v_stamp_at IS DISTINCT FROM '2026-12-01T00:00:00Z' THEN
    RAISE EXCEPTION 'FAIL: freshness stamp advanced on mixed batch with skipped=1 (got %)', v_stamp_at;
  END IF;
END $fence_concurrent_disable$;
ROLLBACK;

-- ===========================================================================
-- (c) Matching expectation updates the row and advances the freshness stamp.
-- ===========================================================================
\echo '--- (c) matching expected_is_active and expected_updated_at updates row ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_matching_update$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_snapshot_updated timestamptz := now() - interval '10 minutes';
  v_res jsonb;
  v_name text;
  v_active boolean;
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-match-model' AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-match-model', 'Old Name', ARRAY['chat'], '{"sync_deactivated":true}'::jsonb, false, v_snapshot_updated, 'api_key');

  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-match-model',
        'name', 'Updated Name',
        'capabilities', jsonb_build_array('chat'),
        'metadata', jsonb_build_object('sync_deactivated', false),
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_is_active', false,
        'expected_updated_at', v_snapshot_updated
      )
    ),
    'fence-test-stamp-c',
    clock_timestamp()
  );

  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 1, 'skipped', 0, 'inserted', 0, 'updated', 1,
    'applied_model_ids', jsonb_build_array('fence-match-model')
  ) THEN
    RAISE EXCEPTION 'FAIL: expected applied=1, skipped=0, inserted=0, updated=1 on matching fence, got %', v_res;
  END IF;

  SELECT name, is_active INTO STRICT v_name, v_active
    FROM public.ai_models
   WHERE provider_id = v_provider AND model_id = 'fence-match-model' AND auth_method = 'api_key';
  IF v_name IS DISTINCT FROM 'Updated Name' OR v_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: matching fenced update did not apply (name=%, is_active=%)', v_name, v_active;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.system_settings WHERE key = 'fence-test-stamp-c') THEN
    RAISE EXCEPTION 'FAIL: freshness stamp was not written when skipped = 0';
  END IF;
END $fence_matching_update$;
ROLLBACK;

-- ===========================================================================
-- (d) Row without control keys is REJECTED (no legacy fallback).
-- ===========================================================================
\echo '--- (d) row without control keys raises invalid_parameter_value ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_missing_controls$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_name text;
  v_active boolean;
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-legacy-model' AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-legacy-model', 'Admin Locked', ARRAY['chat'], '{}'::jsonb, false, now() - interval '5 minutes', 'api_key');

  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(
      v_holder,
      jsonb_build_array(
        jsonb_build_object(
          'provider_id', v_provider,
          'model_id', 'fence-legacy-model',
          'name', 'Unfenced Overwrite',
          'capabilities', jsonb_build_array('chat'),
          'metadata', '{}'::jsonb,
          'is_active', true,
          'updated_at', clock_timestamp(),
          'auth_method', 'api_key'
        )
      ),
      'fence-test-stamp-d',
      clock_timestamp()
    );
    RAISE EXCEPTION 'FAIL: row without fence control keys was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  SELECT name, is_active INTO STRICT v_name, v_active
    FROM public.ai_models
   WHERE provider_id = v_provider AND model_id = 'fence-legacy-model' AND auth_method = 'api_key';
  IF v_name IS DISTINCT FROM 'Admin Locked' OR v_active IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: rejected no-control-key call modified row (name=%, is_active=%)', v_name, v_active;
  END IF;
  IF EXISTS (SELECT 1 FROM public.system_settings WHERE key = 'fence-test-stamp-d') THEN
    RAISE EXCEPTION 'FAIL: rejected no-control-key call wrote freshness stamp';
  END IF;
END $fence_missing_controls$;
ROLLBACK;

-- ===========================================================================
-- (e) Expired or unowned lease raises and leaves writes rolled back.
-- ===========================================================================
\echo '--- (e) expired or unowned lease raises ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DO $fence_expired_lease$
DECLARE
  v_holder uuid := gen_random_uuid();
BEGIN
  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(v_holder, '[]'::jsonb, 'fence-test-stamp-e', clock_timestamp());
    RAISE EXCEPTION 'FAIL: unowned lease was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Health catalogue lease expired%' THEN RAISE; END IF;
  END;

  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');
  UPDATE public.cron_run_leases SET expires_at = clock_timestamp() - interval '1 second' WHERE job = 'ai-provider-health';

  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(v_holder, '[]'::jsonb, 'fence-test-stamp-e', clock_timestamp());
    RAISE EXCEPTION 'FAIL: expired lease was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'Health catalogue lease expired%' THEN RAISE; END IF;
  END;
END $fence_expired_lease$;
ROLLBACK;

-- ===========================================================================
-- (g) Incomplete or contradictory fence controls MUST raise and NEVER fall
--     through to the legacy unconditional upsert. Also verify explicit null
--     expected_updated_at matches a stored NULL updated_at.
-- ===========================================================================
\echo '--- (g) incomplete or contradictory fence controls raise ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_incomplete_controls$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_snapshot_updated timestamptz := now() - interval '10 minutes';
  v_base jsonb;
  v_case record;
  v_res jsonb;
  v_name text;
  v_active boolean;
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-incomplete-model' AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-incomplete-model', 'Admin Locked', ARRAY['chat'], '{}'::jsonb, false, v_snapshot_updated, 'api_key');

  v_base := jsonb_build_object(
    'provider_id', v_provider,
    'model_id', 'fence-incomplete-model',
    'name', 'Overwrite Attempt',
    'capabilities', jsonb_build_array('chat'),
    'metadata', '{}'::jsonb,
    'is_active', true,
    'updated_at', clock_timestamp(),
    'auth_method', 'api_key'
  );

  FOR v_case IN
    SELECT * FROM (VALUES
      ('expected_new=false alone', v_base || jsonb_build_object('expected_new', false)),
      ('expected_new=null alone', v_base || jsonb_build_object('expected_new', NULL)),
      ('expected_is_active=null with expected_updated_at', v_base || jsonb_build_object('expected_is_active', NULL, 'expected_updated_at', v_snapshot_updated)),
      ('expected_is_active without expected_updated_at', v_base || jsonb_build_object('expected_is_active', false)),
      ('expected_updated_at alone (non-null)', v_base || jsonb_build_object('expected_updated_at', v_snapshot_updated)),
      ('expected_updated_at alone (null)', v_base || jsonb_build_object('expected_updated_at', NULL)),
      ('expected_new=true + expected_is_active', v_base || jsonb_build_object('expected_new', true, 'expected_is_active', false, 'expected_updated_at', v_snapshot_updated)),
      ('expected_new=true + expected_updated_at', v_base || jsonb_build_object('expected_new', true, 'expected_updated_at', NULL)),
      ('expected_new=true + expected_is_active=null', v_base || jsonb_build_object('expected_new', true, 'expected_is_active', NULL))
    ) AS t(label, row_json)
  LOOP
    BEGIN
      PERFORM public.write_ai_health_catalog_fenced(v_holder, jsonb_build_array(v_case.row_json), 'fence-test-stamp-g', clock_timestamp());
      RAISE EXCEPTION 'FAIL: invalid control combination (%) was ACCEPTED', v_case.label;
    EXCEPTION WHEN invalid_parameter_value THEN
      NULL;
    END;
  END LOOP;

  -- Confirm the Admin Locked row was never modified by any of those invalid calls.
  SELECT name, is_active INTO STRICT v_name, v_active
    FROM public.ai_models
   WHERE provider_id = v_provider AND model_id = 'fence-incomplete-model' AND auth_method = 'api_key';
  IF v_name IS DISTINCT FROM 'Admin Locked' OR v_active IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'FAIL: invalid controls modified row (name=%, is_active=%)', v_name, v_active;
  END IF;

  -- Explicit expected_updated_at = null + expected_is_active = false is a valid fenced update
  -- (not rejected as incomplete), and fences out a row whose updated_at is non-null.
  v_res := public.write_ai_health_catalog_fenced(
    v_holder,
    jsonb_build_array(
      jsonb_build_object(
        'provider_id', v_provider,
        'model_id', 'fence-incomplete-model',
        'name', 'Null Ts Overwrite Attempt',
        'capabilities', jsonb_build_array('chat'),
        'metadata', '{}'::jsonb,
        'is_active', true,
        'updated_at', clock_timestamp(),
        'auth_method', 'api_key',
        'expected_is_active', false,
        'expected_updated_at', NULL
      )
    ),
    'fence-test-stamp-g-null-ts',
    clock_timestamp()
  );
  IF v_res IS DISTINCT FROM jsonb_build_object(
    'applied', 0, 'skipped', 1, 'inserted', 0, 'updated', 0,
    'applied_model_ids', '[]'::jsonb
  ) THEN
    RAISE EXCEPTION 'FAIL: expected explicit null expected_updated_at with expected_is_active to fence safely, got %', v_res;
  END IF;
END $fence_incomplete_controls$;
ROLLBACK;

-- ===========================================================================
-- (h) Duplicate (provider_id, model_id, auth_method) in a single batch raises.
-- ===========================================================================
\echo '--- (h) duplicate target key in batch raises ---'
BEGIN;
DELETE FROM public.cron_run_leases WHERE job = 'ai-provider-health';
DELETE FROM public.system_settings WHERE key LIKE 'fence-test-stamp%';
DO $fence_duplicate_rows$
DECLARE
  v_holder uuid := gen_random_uuid();
  v_provider uuid;
  v_snapshot_updated timestamptz := now() - interval '10 minutes';
  v_name text;
BEGIN
  INSERT INTO public.ai_providers(provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
    VALUES ('openai', 'OpenAI', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'openai', true, false)
    ON CONFLICT (provider_code) DO NOTHING;
  SELECT id INTO STRICT v_provider FROM public.ai_providers WHERE provider_code = 'openai';
  PERFORM public.acquire_cron_run_lease('ai-provider-health', v_holder, interval '2 minutes');

  DELETE FROM public.ai_models WHERE provider_id = v_provider AND model_id IN ('fence-dup-upd', 'fence-dup-new') AND auth_method = 'api_key';
  INSERT INTO public.ai_models(provider_id, model_id, name, capabilities, metadata, is_active, updated_at, auth_method)
    VALUES (v_provider, 'fence-dup-upd', 'Original Name', ARRAY['chat'], '{}'::jsonb, true, v_snapshot_updated, 'api_key');

  -- Duplicate update target key in same batch must raise.
  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(
      v_holder,
      jsonb_build_array(
        jsonb_build_object(
          'provider_id', v_provider, 'model_id', 'fence-dup-upd', 'name', 'First Write',
          'capabilities', jsonb_build_array('chat'), 'metadata', '{}'::jsonb,
          'is_active', true, 'updated_at', clock_timestamp(), 'auth_method', 'api_key',
          'expected_is_active', true, 'expected_updated_at', v_snapshot_updated
        ),
        jsonb_build_object(
          'provider_id', v_provider, 'model_id', 'fence-dup-upd', 'name', 'Second Write',
          'capabilities', jsonb_build_array('chat'), 'metadata', '{}'::jsonb,
          'is_active', true, 'updated_at', clock_timestamp(), 'auth_method', 'api_key',
          'expected_is_active', true, 'expected_updated_at', v_snapshot_updated
        )
      ),
      'fence-test-stamp-h1',
      clock_timestamp()
    );
    RAISE EXCEPTION 'FAIL: duplicate update target key in batch was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  SELECT name INTO STRICT v_name
    FROM public.ai_models
   WHERE provider_id = v_provider AND model_id = 'fence-dup-upd' AND auth_method = 'api_key';
  IF v_name IS DISTINCT FROM 'Original Name' THEN
    RAISE EXCEPTION 'FAIL: duplicate update batch modified row (name=%)', v_name;
  END IF;

  -- Duplicate insert target key in same batch must raise.
  BEGIN
    PERFORM public.write_ai_health_catalog_fenced(
      v_holder,
      jsonb_build_array(
        jsonb_build_object(
          'provider_id', v_provider, 'model_id', 'fence-dup-new', 'name', 'First Insert',
          'capabilities', jsonb_build_array('chat'), 'metadata', '{}'::jsonb,
          'is_active', true, 'updated_at', clock_timestamp(), 'auth_method', 'api_key',
          'expected_new', true
        ),
        jsonb_build_object(
          'provider_id', v_provider, 'model_id', 'fence-dup-new', 'name', 'Second Insert',
          'capabilities', jsonb_build_array('chat'), 'metadata', '{}'::jsonb,
          'is_active', true, 'updated_at', clock_timestamp(), 'auth_method', 'api_key',
          'expected_new', true
        )
      ),
      'fence-test-stamp-h2',
      clock_timestamp()
    );
    RAISE EXCEPTION 'FAIL: duplicate insert target key in batch was ACCEPTED';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  IF EXISTS (SELECT 1 FROM public.ai_models WHERE provider_id = v_provider AND model_id = 'fence-dup-new') THEN
    RAISE EXCEPTION 'FAIL: duplicate insert batch left row behind';
  END IF;
END $fence_duplicate_rows$;
ROLLBACK;

\echo '=== write_ai_health_catalog_fence: ALL CHECKS PASSED ==='
