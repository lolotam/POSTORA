-- Job status is a UI outcome, not proof that a provider did not accept a submission.
ALTER TABLE public.ai_generation_jobs
  ADD COLUMN byo_reserved_at timestamptz,
  ADD COLUMN byo_state text CHECK (byo_state IN ('held', 'dispatched', 'spent', 'released'));

CREATE FUNCTION public.settle_byo_generation_697() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.byo_state = 'held' AND NEW.dispatched_at IS NOT NULL THEN
    NEW.byo_state := 'dispatched';
  END IF;
  IF NEW.status = 'succeeded' OR (NEW.modality = 'video' AND NEW.provider_job_id IS NOT NULL
      AND NEW.status IN ('failed', 'archiving')) THEN
    NEW.byo_state := CASE WHEN NEW.credential_source = 'byo' THEN 'spent' ELSE 'released' END;
  ELSIF NEW.status = 'timeout' AND OLD.byo_state = 'held' AND NEW.dispatched_at IS NULL THEN
    NEW.byo_state := 'released';
  -- The worker can reach a platform fallback only after definitive BYO rejection.
  -- Leave its platform failure classification untouched for trial accounting.
  ELSIF NEW.status = 'failed' AND NEW.credential_source = 'platform'
      AND NEW.params->>'worker' = 'true' AND NEW.params->>'error_code' = 'ai_outcome_unknown' THEN
    NEW.byo_state := 'released';
  ELSIF NEW.status = 'failed' AND (NEW.byo_state = 'held' OR NEW.params->>'failure_class' = 'definite'
      OR (NEW.params->>'worker' = 'true' AND NEW.dispatched_at IS NULL)) THEN
    NEW.byo_state := 'released';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.settle_byo_generation_697() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER settle_byo_generation_697 BEFORE UPDATE OF status, dispatched_at ON public.ai_generation_jobs
  FOR EACH ROW WHEN (OLD.byo_state IN ('held', 'dispatched')) EXECUTE FUNCTION public.settle_byo_generation_697();

CREATE FUNCTION public.reserve_byo_generation_697(
  p_user_id uuid, p_kind text, p_model_id text, p_params jsonb,
  p_request_id text DEFAULT NULL, p_references jsonb DEFAULT '[]',
  p_job_id uuid DEFAULT NULL, p_claim_token uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_now timestamptz;
  v_id uuid;
  v_job public.ai_generation_jobs%ROWTYPE;
  v_hour bigint;
  v_active bigint;
  v_async boolean := p_kind = 'image_async';
  v_video boolean := p_kind = 'video';
BEGIN
  IF p_user_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('lookup','worker','image_sync','image_async','video')
     OR jsonb_typeof(p_params) IS DISTINCT FROM 'object'
     OR (p_request_id IS NOT NULL AND (length(p_request_id) NOT BETWEEN 8 AND 100 OR p_kind IN ('worker','video')))
     OR (p_kind = 'lookup' AND p_request_id IS NULL)
     OR (v_async AND jsonb_typeof(p_references) IS DISTINCT FROM 'array') THEN
    RAISE EXCEPTION 'Invalid generation admission' USING ERRCODE = '22023';
  END IF;
  -- Lookup never reserves; the writer repeats the replay check under the owner lock.
  IF p_kind <> 'lookup' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('byo:697:' || p_user_id::text, 0));
  END IF;
  v_now := clock_timestamp();
  IF p_request_id IS NOT NULL THEN
    SELECT id INTO v_id FROM public.ai_generation_jobs
      WHERE user_id = p_user_id AND modality = 'image' AND request_id = p_request_id;
    IF FOUND THEN RETURN jsonb_build_object('outcome','replayed','job_id',v_id); END IF;
    IF p_kind = 'lookup' THEN RETURN jsonb_build_object('outcome','new'); END IF;
  END IF;

  IF p_kind = 'worker' THEN
    SELECT * INTO v_job FROM public.ai_generation_jobs
      WHERE id = p_job_id AND user_id = p_user_id AND claim_token = p_claim_token
        AND modality = 'image' AND status = 'running' AND params->>'worker' = 'true'
        AND byo_state IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome','stale'); END IF;
  END IF;

  -- A legacy BYO worker row already occupies a slot. Promote it without counting it twice.
  SELECT count(*) FILTER (WHERE coalesce(byo_reserved_at, created_at) >= v_now - interval '1 hour'),
         count(*) FILTER (WHERE byo_state IN ('held','dispatched') OR
           (byo_state IS NULL AND status IN ('queued','running')))
    INTO v_hour,v_active FROM public.ai_generation_jobs
    WHERE user_id = p_user_id AND id IS DISTINCT FROM v_job.id AND
      (byo_state IN ('held','dispatched','spent') OR (byo_state IS NULL AND credential_source = 'byo'));
  IF v_hour >= 10 OR v_active >= 2 THEN
    RETURN jsonb_build_object('outcome','limited','reason',CASE WHEN v_hour >= 10 THEN 'hourly' ELSE 'concurrent' END);
  END IF;

  IF p_kind = 'worker' THEN
    UPDATE public.ai_generation_jobs SET byo_reserved_at = v_now, byo_state = 'dispatched'
      WHERE id = v_job.id RETURNING id INTO v_id;
  ELSE
    INSERT INTO public.ai_generation_jobs (user_id, provider, model_id, modality, credential_source, status,
      params, request_id, byo_reserved_at, byo_state)
    VALUES (p_user_id, CASE WHEN v_async THEN 'postora' ELSE 'higgsfield' END,
      coalesce(nullif(p_model_id,''),'auto'), CASE WHEN v_video THEN 'video' ELSE 'image' END, 'byo',
      CASE WHEN v_async THEN 'queued' ELSE 'running' END,
      (p_params - 'failure_class' - 'worker' - 'byo_sync_reservation') || CASE
        WHEN v_async THEN '{"worker":true,"image_source":"byo"}'::jsonb
        WHEN v_video THEN '{"reservation":false}'::jsonb
        ELSE '{"byo_sync_reservation":true,"image_source":"byo"}'::jsonb END,
      p_request_id, v_now, CASE WHEN v_async THEN 'held' ELSE 'dispatched' END)
    RETURNING id INTO v_id;
    IF v_async THEN
      INSERT INTO public.ai_image_job_payloads(job_id, reference_images) VALUES (v_id, p_references);
    END IF;
  END IF;
  RETURN jsonb_build_object('outcome',CASE WHEN v_async THEN 'queued' ELSE 'reserved' END,'job_id',v_id);
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_byo_generation_697(uuid,text,text,jsonb,text,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_byo_generation_697(uuid,text,text,jsonb,text,jsonb,uuid,uuid) TO service_role;
