// deno-lint-ignore-file no-import-prefix
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { describeImageFailure } from "./imageFailure.ts";

for (const [message, code] of [
  ["All image providers failed: credits", "ai_not_configured"],
  ["missing key", "ai_not_configured"],
  ["unsupported provider", "ai_provider_unsupported"],
  ["credits", "ai_credits_exhausted"],
  ["rate limit", "ai_rate_limited"],
  ["did not return an image", "ai_no_image"],
  ["no image", "ai_no_image"],
  ["empty response", "ai_gateway_empty"],
  ["gateway", "ai_gateway_error"],
  ["Google API", "ai_gateway_error"],
  ["unexpected", "ai_error"],
  ["AtlasCloud credits exhausted: submit: HTTP 402: insufficient balance", "ai_credits_exhausted"],
  ["AtlasCloud rate limited: submit: HTTP 429: too many requests", "ai_rate_limited"],
  ["AtlasCloud key refused: submit: HTTP 401: unauthorized", "ai_not_configured"],
  ["All image providers failed. Attempts: [primary] atlascloud/google/x: AtlasCloud credits exhausted", "ai_credits_exhausted"],
]) {
  Deno.test(`failure mapping: ${message}`, () => {
    assertEquals(describeImageFailure(message).code, code);
  });
}
