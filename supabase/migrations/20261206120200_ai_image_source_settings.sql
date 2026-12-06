-- ===========================================================================
-- AI image source settings and the own-account Higgsfield model cache
-- (Migration C of 3; Migration B, the AtlasCloud provider, sits between them
-- and is independent of this file).
--
-- Plan:  docs/superpowers/plans/2026-12-06-ai-image-plan-limits-free-trial.md
--        (section 5 is this file, section 8 the SQL suite).
--
-- WHAT THIS ADDS
--   1. ai_image_user_settings   the user's DEFAULT image source ('platform' =
--      Postora's subscription, 'byo' = their own Higgsfield account) and the
--      model they last picked for it. A UI preference ONLY: the server never
--      reads it. The generate-image handler trusts only body.source, so a
--      saved 'byo' cannot change who pays for a caller that sends no source
--      (canvas nodes, YouTube thumbnails, n8n-api, MCP keep legacy routing).
--      No row = the user has not chosen. Owner-only RLS.
--   2. higgsfield_user_model_cache   a per-user cache of the image models the
--      user's own Higgsfield account offers. Service role only: the listing
--      and the request validation both go through it, so they cannot drift.
--   3. enqueue_ai_image_job   same signature, same grants; the one change is
--      credential_source = 'byo' for a job tagged params.image_source = 'byo'
--      (it was always 'platform'), so checkByoGenerationLimits sees a queued
--      own-account job. Untagged and 'platform' jobs are written exactly as
--      before, which is what keeps the deploy order of the plan safe.
--
-- An own-account job never enters the admission ledger of Migration A: the
-- handler enqueues it directly, so no admission row exists, the job-end
-- trigger finds nothing to settle, and the Free trial counter is untouched.
--
-- IDEMPOTENT, NO BEGIN/COMMIT (the suite applies it twice in one
-- transaction). APPLY AS supabase_admin: a REVOKE issued by a non-owner is
-- only a WARNING that changes nothing.
--
-- ROLLBACK (after the new generate-image handler and the frontend that read
-- these tables are gone):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   DROP TABLE IF EXISTS public.higgsfield_user_model_cache;
--   DROP TABLE IF EXISTS public.ai_image_user_settings;
--   -- enqueue_ai_image_job back to the body of 20261107120000_ai_image_jobs_worker.sql:
--   CREATE OR REPLACE FUNCTION public.enqueue_ai_image_job(
--     p_user_id uuid, p_model_id text, p_params jsonb, p_references jsonb
--   ) RETURNS uuid
--   LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
--   AS $fn$
--   DECLARE v_id uuid;
--   BEGIN
--     IF p_user_id IS NULL OR p_params IS NULL OR jsonb_typeof(p_params) <> 'object' THEN
--       RAISE EXCEPTION 'enqueue_ai_image_job: user and params object are required' USING ERRCODE = '22023';
--     END IF;
--     INSERT INTO public.ai_generation_jobs (user_id, provider, model_id, modality, credential_source, status, params)
--     VALUES (p_user_id, 'postora', COALESCE(NULLIF(p_model_id, ''), 'auto'), 'image', 'platform', 'queued',
--             p_params || jsonb_build_object('worker', true))
--     RETURNING id INTO v_id;
--     INSERT INTO public.ai_image_job_payloads (job_id, reference_images)
--     VALUES (v_id, COALESCE(p_references, '[]'::jsonb));
--     RETURN v_id;
--   END;
--   $fn$;
--   COMMIT;
-- Jobs already queued as 'byo' stay valid: the check constraint on
-- ai_generation_jobs.credential_source has always allowed it.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The user's default image source. Four owner-only policies; no row for the
--    user means "not chosen". The browser reads and writes it directly (it is
--    a preference, not an entitlement), so RLS is the whole boundary: every
--    policy pins user_id to auth.uid(), and the update policy also pins the
--    NEW row so a row cannot be handed to another user.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_image_user_settings (
  user_id      uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  image_source text NOT NULL CHECK (image_source IN ('platform', 'byo')),
  byo_model_id text CHECK (byo_model_id IS NULL OR length(byo_model_id) <= 200),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.ai_image_user_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_image_user_settings_owner_select ON public.ai_image_user_settings;
CREATE POLICY ai_image_user_settings_owner_select ON public.ai_image_user_settings
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS ai_image_user_settings_owner_insert ON public.ai_image_user_settings;
CREATE POLICY ai_image_user_settings_owner_insert ON public.ai_image_user_settings
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS ai_image_user_settings_owner_update ON public.ai_image_user_settings;
CREATE POLICY ai_image_user_settings_owner_update ON public.ai_image_user_settings
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS ai_image_user_settings_owner_delete ON public.ai_image_user_settings;
CREATE POLICY ai_image_user_settings_owner_delete ON public.ai_image_user_settings
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

DROP TRIGGER IF EXISTS update_ai_image_user_settings_updated_at ON public.ai_image_user_settings;
CREATE TRIGGER update_ai_image_user_settings_updated_at
  BEFORE UPDATE ON public.ai_image_user_settings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

REVOKE ALL ON TABLE public.ai_image_user_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_image_user_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_image_user_settings TO service_role;

COMMENT ON TABLE public.ai_image_user_settings IS
  'UI preference only: the default AI image source (platform or the user''s own Higgsfield account). The generate-image server never reads it; it trusts body.source alone.';

-- ---------------------------------------------------------------------------
-- 2. The cache of a user's own Higgsfield image models. Service role only:
--    the models come from the user's live token and are not the browser's to
--    write. RLS on, an explicit deny for the browser roles, no client grants.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.higgsfield_user_model_cache (
  user_id    uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  models     jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.higgsfield_user_model_cache ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS higgsfield_user_model_cache_no_client_access ON public.higgsfield_user_model_cache;
CREATE POLICY higgsfield_user_model_cache_no_client_access ON public.higgsfield_user_model_cache
  AS PERMISSIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

REVOKE ALL ON TABLE public.higgsfield_user_model_cache FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.higgsfield_user_model_cache TO service_role;

COMMENT ON TABLE public.higgsfield_user_model_cache IS
  'Per-user cache (about one hour) of the image models the user''s own Higgsfield account lists. Written and read by the edge functions only.';

-- ---------------------------------------------------------------------------
-- 3. enqueue_ai_image_job: an own-account job is recorded as 'byo'. Everything
--    else, including the placeholder model, the worker marker, the payload row
--    and the argument check, is the body of 20261107120000 unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enqueue_ai_image_job(
  p_user_id uuid, p_model_id text, p_params jsonb, p_references jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_user_id IS NULL OR p_params IS NULL OR jsonb_typeof(p_params) <> 'object' THEN
    RAISE EXCEPTION 'enqueue_ai_image_job: user and params object are required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.ai_generation_jobs (user_id, provider, model_id, modality, credential_source, status, params)
  VALUES (p_user_id, 'postora', COALESCE(NULLIF(p_model_id, ''), 'auto'), 'image',
          CASE WHEN p_params ->> 'image_source' = 'byo' THEN 'byo' ELSE 'platform' END,
          'queued', p_params || jsonb_build_object('worker', true))
  RETURNING id INTO v_id;
  INSERT INTO public.ai_image_job_payloads (job_id, reference_images)
  VALUES (v_id, COALESCE(p_references, '[]'::jsonb));
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_ai_image_job(uuid, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_ai_image_job(uuid, text, jsonb, jsonb) TO service_role;
