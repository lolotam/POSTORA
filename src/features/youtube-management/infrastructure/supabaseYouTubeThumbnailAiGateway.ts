import { supabase } from "@/integrations/supabase/client";
import { resolveAiImageResponse } from "@/lib/aiGenerationJobWatcher";
import {
  AI_IMAGE_TRIAL_EXHAUSTED,
  AiImageTrialExhaustedError,
  readAiImageInvokeError,
} from "@/lib/aiImageErrors";
import type { YouTubeThumbnailAiGateway } from "../application/ports";

// Bounded timeout for the initial generate-image submission call.
export const YOUTUBE_THUMBNAIL_AI_SUBMIT_TIMEOUT_MS = 30_000;

/**
 * Generates a thumbnail with the app's own image generator.
 *
 * The request is the one `/post` sends today — `prompt`, `aspectRatio: "16:9"`,
 * the reference images and `async: true` — so the generator, its limits
 * and its billing stay where they are.
 */
export class SupabaseYouTubeThumbnailAiGateway implements YouTubeThumbnailAiGateway {
  async generate(params: {
    prompt: string;
    referenceImage?: string;
    referenceImages?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ imageUrl: string }> {
    if (params.signal?.aborted) throw new Error("Image generation was cancelled");

    const refs = (params.referenceImages ?? []).filter((url) => typeof url === "string" && url.length > 0).slice(0, 5);
    const firstReference = params.referenceImage || refs[0] || undefined;
    const referenceImages = refs.length > 0 ? refs.map((url, idx) => ({ url, priority: idx + 1 })) : undefined;

    const { data: raw, error } = await supabase.functions.invoke("generate-image", {
      body: {
        prompt: params.prompt,
        aspectRatio: "16:9",
        referenceImage: firstReference,
        ...(referenceImages ? { referenceImages } : {}),
        async: true,
      },
      timeout: YOUTUBE_THUMBNAIL_AI_SUBMIT_TIMEOUT_MS,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (error) {
      // The server's own reason travels with the failure, so the UI can tell
      // a spent Free trial (which has an upgrade path) from a provider error.
      const failure = await readAiImageInvokeError(error);
      if (failure.code === AI_IMAGE_TRIAL_EXHAUSTED) {
        throw new AiImageTrialExhaustedError(failure.message || "Free AI images used up");
      }
      throw error;
    }

    const data = await resolveAiImageResponse(raw);
    if (!data) throw new Error("Image generation failed");
    if (data.success === false) throw new Error(String(data.message ?? "Image generation failed"));
    if (data.error) throw new Error(String(data.error));
    const imageUrl = data.imageUrl;
    if (typeof imageUrl !== "string" || imageUrl.length === 0) {
      throw new Error("Image generation failed");
    }
    return { imageUrl };
  }
}

export const defaultYouTubeThumbnailAiGateway = new SupabaseYouTubeThumbnailAiGateway();
