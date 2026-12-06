/**
 * What a client is told when the provider did not confirm the result.
 *
 * Provider-neutral on purpose: the chain may have run on any provider, so
 * pointing the user at one provider's history would be wrong half the time.
 */
export const AI_IMAGE_OUTCOME_UNKNOWN_MESSAGE =
  "The image provider did not confirm the result. Please try again.";

/**
 * The failure a caller sees: a stable code and a generic message.
 *
 * WHY THE MESSAGE IS GENERIC
 *   The text of a provider failure can carry anything: a key echoed back, a
 *   prompt, an internal URL, a stack of the provider's own words. This
 *   function's result is shown to every caller of the API, so the provider
 *   text never travels with it. The details belong in the log, and the
 *   caller that caught the error is the one that writes it there.
 *
 *   The code is the part a client may rely on: it is stable, and it says
 *   what the caller can do about it (upgrade, wait, ask an administrator).
 */
export function describeImageFailure(errMsg: string): { code: string; message: string } {
  const lower = errMsg.toLowerCase();
  let error_code = 'ai_error';
  let message = 'Image generation failed. Please try again.';

  // AtlasCloud answers with a stable marker, so its three operational failures
  // map to their own codes. They come first: an aggregated "all providers
  // failed" message carries the marker too, and the specific code says more
  // than "not configured" does.
  if (lower.includes('atlascloud credits exhausted')) {
    error_code = 'ai_credits_exhausted';
    message = 'AI credits exhausted. Please add credits to continue.';
  } else if (lower.includes('atlascloud rate limited')) {
    error_code = 'ai_rate_limited';
    message = 'Too many requests. Please wait a moment and try again.';
  } else if (lower.includes('atlascloud key refused')) {
    error_code = 'ai_not_configured';
    message = 'Image generation is not configured. Set the AtlasCloud API key (ATLASCLOUD_API_KEY) for the model selected in admin settings.';
  } else if (lower.includes('all image providers failed') || lower.includes('missing ')) {
    error_code = 'ai_not_configured';
    message = 'Image generation is not configured. Set the provider API key (e.g. OPENAI_API_KEY or GOOGLE_AI_STUDIO_KEY) for the model selected in admin settings.';
  } else if (lower.includes('unsupported provider')) {
    error_code = 'ai_provider_unsupported';
    message = 'The configured image provider is not supported by this function.';
  } else if (lower.includes('credits')) {
    error_code = 'ai_credits_exhausted';
    message = 'AI credits exhausted. Please add credits to continue.';
  } else if (lower.includes('rate limit')) {
    error_code = 'ai_rate_limited';
    message = 'Too many requests. Please wait a moment and try again.';
  } else if (lower.includes('did not return an image') || lower.includes('no image')) {
    error_code = 'ai_no_image';
    message = 'The model could not generate an image.';
  } else if (lower.includes('empty response')) {
    error_code = 'ai_gateway_empty';
    message = 'The AI gateway returned an empty response.';
  } else if (lower.includes('gateway') || lower.includes('google api')) {
    error_code = 'ai_gateway_error';
    message = 'AI provider error. Please try again.';
  }
  return { code: error_code, message };
}
