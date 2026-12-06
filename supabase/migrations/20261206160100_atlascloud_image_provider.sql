-- AtlasCloud as a selectable image provider (Migration B of the AI image plan work).
--
-- Purpose
--   Register AtlasCloud in ai_providers so an administrator can activate Atlas image
--   models like any other provider, and seed the five text-to-image models the product
--   ships with. No key is written here: one key policy reads ATLASCLOUD_API_KEY (or the
--   provider_api_keys row the admin Test button saves) at runtime, so the test, the
--   health check and the dispatch all use the same credential.
--
-- The five models are seeded INACTIVE (is_active = false). They were written from the
-- documented API and never verified against a live key, so an administrator activates
-- them in Admin › AI Configuration once a key is set and the model works. The image
-- chain only ever uses an active model row, so an inactive seed is invisible until
-- then.
--
-- Rollback
--   DELETE FROM public.ai_models
--     WHERE model_id IN (
--       'google/nano-banana-2/text-to-image',
--       'google/nano-banana-pro/text-to-image',
--       'openai/gpt-image-2/text-to-image',
--       'bytedance/seedream-v5.0-pro/text-to-image',
--       'black-forest-labs/flux-2-pro/text-to-image'
--     )
--     AND provider_id = (SELECT id FROM public.ai_providers WHERE provider_code = 'atlascloud');
--   -- Only the five rows this migration seeded are removed: a model an
--   -- administrator added under the same provider keeps its own row, and so
--   -- does a row that already existed before this migration (the insert does
--   -- nothing for a row that is already there).
--   DELETE FROM public.ai_providers WHERE provider_code = 'atlascloud';
--   -- The provider row is removed only when no model row of it is left.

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
--
-- is_active = false: an administrator activates them in the dashboard. DO NOTHING on
-- conflict, so a row that already exists keeps ITS is_active: this migration never
-- switches a model an administrator has already decided on.
INSERT INTO public.ai_models (provider_id, model_id, name, description, capabilities, auth_method, is_active)
SELECT p.id, m.model_id, m.name, m.description, ARRAY['image']::text[], 'api_key', false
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
