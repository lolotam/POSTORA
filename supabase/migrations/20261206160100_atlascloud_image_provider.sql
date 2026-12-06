-- AtlasCloud as a selectable image provider (Migration B of the AI image plan work).
--
-- Purpose
--   Register AtlasCloud in ai_providers so an administrator can activate Atlas image
--   models like any other provider, and seed the five text-to-image models the product
--   ships with. No key is written here: one key policy reads ATLASCLOUD_API_KEY (or the
--   provider_api_keys row the admin Test button saves) at runtime, so the test, the
--   health check and the dispatch all use the same credential.
--
-- Rollback
--   DELETE FROM public.ai_models
--     WHERE provider_id = (SELECT id FROM public.ai_providers WHERE provider_code = 'atlascloud');
--   DELETE FROM public.ai_providers WHERE provider_code = 'atlascloud';

-- The provider row. AtlasCloud has no streaming endpoint, so supports_streaming is false.
INSERT INTO public.ai_providers (provider_code, name, api_endpoint, api_key_env_var, api_type, supports_streaming, is_active)
VALUES ('atlascloud', 'AtlasCloud', 'https://api.atlascloud.ai/api/v1', 'ATLASCLOUD_API_KEY', 'atlascloud', false, true)
ON CONFLICT (provider_code) DO UPDATE SET
  name = EXCLUDED.name,
  api_endpoint = EXCLUDED.api_endpoint,
  api_key_env_var = EXCLUDED.api_key_env_var,
  api_type = EXCLUDED.api_type,
  supports_streaming = EXCLUDED.supports_streaming,
  is_active = EXCLUDED.is_active,
  updated_at = now();

-- The image models. The model ids are the Atlas ones ("<vendor>/<model>/<task>"), and the
-- aspect ratio is chosen per request, so nothing else is pinned here.
INSERT INTO public.ai_models (provider_id, model_id, name, description, capabilities, auth_method)
SELECT p.id, m.model_id, m.name, m.description, ARRAY['image']::text[], 'api_key'
FROM public.ai_providers p,
(VALUES
  ('google/nano-banana-2/text-to-image', 'Nano Banana 2', 'Google Nano Banana 2, text to image'),
  ('google/nano-banana-pro/text-to-image', 'Nano Banana Pro', 'Google Nano Banana Pro, text to image'),
  ('openai/gpt-image-2/text-to-image', 'GPT Image 2', 'OpenAI GPT Image 2, text to image'),
  ('bytedance/seedream-v5.0-pro/text-to-image', 'Seedream 5.0 Pro', 'ByteDance Seedream 5.0 Pro, text to image'),
  ('black-forest-labs/flux-2-pro/text-to-image', 'FLUX 2 Pro', 'Black Forest Labs FLUX 2 Pro, text to image')
) AS m(model_id, name, description)
WHERE p.provider_code = 'atlascloud'
ON CONFLICT (provider_id, model_id, auth_method) DO NOTHING;
