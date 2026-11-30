/**
 * Uploads the chosen Reel cover through the media upload path.
 *
 * The same edge function the media library uses, so the cover is stored and
 * recorded like any other image and the post carries a public HTTPS URL.
 */

import { supabase } from "@/integrations/supabase/client";

async function readAsBase64(file: File): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.readAsDataURL(file);
  });
}

/** The message the upload answer carries, without the provider's raw body. */
async function uploadErrorMessage(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    const payload = await context.clone().json().catch(() => null) as { error?: unknown } | null;
    if (typeof payload?.error === "string") return payload.error;
  }
  return error instanceof Error && error.message ? error.message : "The cover image could not be uploaded.";
}

/**
 * Uploads the cover and returns its public HTTPS URL.
 *
 * Throws when the upload fails or leaves no public URL: the caller shows the
 * reason and the post is published without a cover.
 */
export async function uploadReelCoverImage(file: File): Promise<string> {
  const base64 = await readAsBase64(file);
  const { data, error } = await supabase.functions.invoke("cloudinary-upload", {
    body: { fileData: base64, fileName: file.name, fileType: "image" },
  });
  if (error) throw new Error(await uploadErrorMessage(error));

  const payload = data as { success?: boolean; error?: string; url?: string } | null;
  if (!payload?.success) {
    throw new Error(payload?.error || "The cover image could not be uploaded.");
  }
  const url = typeof payload.url === "string" ? payload.url.trim() : "";
  if (!url.startsWith("https://")) {
    throw new Error("The cover image was uploaded without a public URL.");
  }
  return url;
}
