-- Fence leased AI model catalogue writes against concurrent admin edits (Issue #646).
--
-- Wrap DROP + CREATE + REVOKE + GRANT in one transaction so psql -f (used by
-- both scripts/db-harness.sh and production) never exposes a missing function
-- or a SECURITY DEFINER function with default EXECUTE grants.
BEGIN;

-- Replacing the void return type with jsonb requires dropping the existing
-- function first; PostgreSQL forbids changing a function's return type with
-- CREATE OR REPLACE.
DROP FUNCTION IF EXISTS public.write_ai_health_catalog(uuid, jsonb, text, timestamptz);

-- Fencing is transactional: lease takeover/release waits for this row lock.
-- Even a server statement left running after an HTTP abort cannot overlap the
-- next holder's catalogue writes. The deadline is checked again after writes.
--
-- Each element of p_rows may carry optional optimistic-concurrency control keys
-- that are not columns on public.ai_models:
--   - expected_new (boolean): true when the caller expects to insert a new row.
--     Must not carry expected_is_active or expected_updated_at. Uses
--     ON CONFLICT DO NOTHING; a conflict is counted as skipped.
--   - expected_is_active (boolean) + expected_updated_at (timestamptz | null):
--     both keys must be present (expected_new absent). Updates an existing row
--     only while is_active and updated_at still match the caller's read
--     snapshot; zero matched rows is counted as skipped.
--   - no control keys present: preserves the legacy unconditional upsert for
--     already-deployed callers during rollout. Any row with a partial or
--     contradictory set of control keys raises invalid_parameter_value.
CREATE OR REPLACE FUNCTION public.write_ai_health_catalog(
  p_holder uuid,
  p_rows jsonb,
  p_stamp_key text,
  p_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expires timestamptz;
  v_rows jsonb := coalesce(p_rows, '[]'::jsonb);
  v_applied integer := 0;
  v_skipped integer := 0;
  v_inserted integer := 0;
  v_updated integer := 0;
  v_applied_model_ids jsonb := '[]'::jsonb;
BEGIN
  SELECT expires_at INTO v_expires FROM public.cron_run_leases
    WHERE job = 'ai-provider-health' AND holder = p_holder FOR UPDATE;
  IF v_expires IS NULL OR v_expires <= clock_timestamp() OR p_at < clock_timestamp() - interval '15 seconds' THEN
    RAISE EXCEPTION 'Health catalogue lease expired';
  END IF;

  IF jsonb_typeof(v_rows) <> 'array' THEN
    RAISE EXCEPTION 'write_ai_health_catalog: p_rows must be a JSON array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Branching uses JSON key presence (? operator), never decoded values.
  -- A row carrying any control key with an incomplete or contradictory set
  -- is rejected immediately rather than falling through to legacy upsert.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_rows) AS r(elem)
    WHERE jsonb_typeof(r.elem) <> 'object'
       OR (
         (r.elem ? 'expected_new' OR r.elem ? 'expected_is_active' OR r.elem ? 'expected_updated_at')
         AND NOT (
           (
             r.elem ? 'expected_new'
             AND NOT (r.elem ? 'expected_is_active')
             AND NOT (r.elem ? 'expected_updated_at')
             AND jsonb_typeof(r.elem -> 'expected_new') = 'boolean'
             AND (r.elem ->> 'expected_new')::boolean IS TRUE
           )
           OR (
             NOT (r.elem ? 'expected_new')
             AND r.elem ? 'expected_is_active'
             AND r.elem ? 'expected_updated_at'
             AND jsonb_typeof(r.elem -> 'expected_is_active') = 'boolean'
             AND jsonb_typeof(r.elem -> 'expected_updated_at') IN ('null', 'string')
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'write_ai_health_catalog: invalid fence control keys on row'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_populate_recordset(NULL::public.ai_models, v_rows) AS m
    WHERE m.provider_id IS NULL OR m.model_id IS NULL OR m.auth_method IS NULL
  ) THEN
    RAISE EXCEPTION 'write_ai_health_catalog: row missing provider_id, model_id, or auth_method'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_populate_recordset(NULL::public.ai_models, v_rows) AS m
    GROUP BY m.provider_id, m.model_id, m.auth_method
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'write_ai_health_catalog: duplicate (provider_id, model_id, auth_method) in batch'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  WITH
    input_rows AS (
      SELECT
        m.provider_id,
        m.model_id,
        m.name,
        m.description,
        m.capabilities,
        m.context_limit,
        m.cost_per_1m_input_tokens,
        m.cost_per_1m_output_tokens,
        m.metadata,
        m.is_active,
        m.updated_at,
        m.auth_method,
        c.expected_is_active,
        c.expected_updated_at,
        CASE
          WHEN raw.elem ? 'expected_new' THEN 'new'
          WHEN raw.elem ? 'expected_is_active' THEN 'update'
          ELSE 'legacy'
        END AS fence_mode
      FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS raw(elem, ordinality)
      JOIN ROWS FROM (
        jsonb_populate_recordset(NULL::public.ai_models, v_rows)
      ) WITH ORDINALITY AS m
        ON m.ordinality = raw.ordinality
      JOIN ROWS FROM (
        jsonb_to_recordset(v_rows) AS (
          expected_is_active boolean,
          expected_updated_at timestamptz
        )
      ) WITH ORDINALITY AS c
        ON c.ordinality = raw.ordinality
    ),
    new_rows AS (
      SELECT * FROM input_rows WHERE fence_mode = 'new'
    ),
    inserted_new AS (
      INSERT INTO public.ai_models (
        provider_id, model_id, name, description, capabilities, context_limit,
        cost_per_1m_input_tokens, cost_per_1m_output_tokens, metadata, is_active, updated_at, auth_method
      )
      SELECT
        provider_id, model_id, name, description, capabilities, context_limit,
        cost_per_1m_input_tokens, cost_per_1m_output_tokens, metadata, is_active, updated_at, auth_method
      FROM new_rows
      ON CONFLICT (provider_id, model_id, auth_method) DO NOTHING
      RETURNING model_id
    ),
    fenced_rows AS (
      SELECT * FROM input_rows WHERE fence_mode = 'update'
    ),
    updated_fenced AS (
      UPDATE public.ai_models AS target
         SET name = f.name,
             description = f.description,
             capabilities = f.capabilities,
             context_limit = f.context_limit,
             cost_per_1m_input_tokens = f.cost_per_1m_input_tokens,
             cost_per_1m_output_tokens = f.cost_per_1m_output_tokens,
             metadata = f.metadata,
             is_active = f.is_active,
             updated_at = f.updated_at
        FROM fenced_rows AS f
       WHERE target.provider_id = f.provider_id
         AND target.model_id = f.model_id
         AND target.auth_method = f.auth_method
         AND target.is_active = f.expected_is_active
         AND target.updated_at IS NOT DISTINCT FROM f.expected_updated_at
      RETURNING target.model_id
    ),
    -- Legacy rollout-window branch for callers that omit all control keys.
    -- To be removed by a later migration once no deployed caller omits the control keys.
    legacy_rows AS (
      SELECT * FROM input_rows WHERE fence_mode = 'legacy'
    ),
    upserted_legacy AS (
      INSERT INTO public.ai_models (
        provider_id, model_id, name, description, capabilities, context_limit,
        cost_per_1m_input_tokens, cost_per_1m_output_tokens, metadata, is_active, updated_at, auth_method
      )
      SELECT
        provider_id, model_id, name, description, capabilities, context_limit,
        cost_per_1m_input_tokens, cost_per_1m_output_tokens, metadata, is_active, updated_at, auth_method
      FROM legacy_rows
      ON CONFLICT (provider_id, model_id, auth_method) DO UPDATE SET
        name = EXCLUDED.name, description = EXCLUDED.description, capabilities = EXCLUDED.capabilities,
        context_limit = EXCLUDED.context_limit, cost_per_1m_input_tokens = EXCLUDED.cost_per_1m_input_tokens,
        cost_per_1m_output_tokens = EXCLUDED.cost_per_1m_output_tokens, metadata = EXCLUDED.metadata,
        is_active = EXCLUDED.is_active, updated_at = EXCLUDED.updated_at
      RETURNING model_id
    ),
    applied_ids AS (
      SELECT model_id FROM inserted_new
      UNION ALL
      SELECT model_id FROM updated_fenced
      UNION ALL
      SELECT model_id FROM upserted_legacy
    )
  SELECT
    (SELECT count(*)::integer FROM inserted_new),
    (SELECT count(*)::integer FROM updated_fenced)
      + (SELECT count(*)::integer FROM upserted_legacy),
    ((SELECT count(*)::integer FROM new_rows) - (SELECT count(*)::integer FROM inserted_new))
      + ((SELECT count(*)::integer FROM fenced_rows) - (SELECT count(*)::integer FROM updated_fenced)),
    coalesce((SELECT jsonb_agg(model_id ORDER BY model_id) FROM applied_ids), '[]'::jsonb)
  INTO v_inserted, v_updated, v_skipped, v_applied_model_ids;

  v_applied := v_inserted + v_updated;

  -- Only advance the freshness stamp when the whole batch applied cleanly so a
  -- conflicted write is retried on the next run instead of hiding stale rows.
  IF v_skipped = 0 THEN
    INSERT INTO public.system_settings(key, value) VALUES (p_stamp_key, jsonb_build_object('at', p_at))
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
  END IF;

  IF v_expires <= clock_timestamp() OR p_at < clock_timestamp() - interval '15 seconds' THEN
    RAISE EXCEPTION 'Health catalogue lease expired';
  END IF;

  RETURN jsonb_build_object(
    'applied', v_applied,
    'skipped', v_skipped,
    'inserted', v_inserted,
    'updated', v_updated,
    'applied_model_ids', v_applied_model_ids
  );
END $$;

REVOKE ALL ON FUNCTION public.write_ai_health_catalog(uuid, jsonb, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.write_ai_health_catalog(uuid, jsonb, text, timestamptz) TO service_role;

COMMIT;
