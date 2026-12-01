/**
 * Uploads the chosen Reel cover through the media upload path.
 *
 * The same edge function the media library uses, so the cover is stored and
 * recorded like any other image and the post carries a public HTTPS URL. The
 * URL is checked against the origins Postora is willing to serve media from
 * before it is handed back: Meta fetches it, so a foreign host would put a
 * picture nobody controls on the post.
 */

import { supabase } from "@/integrations/supabase/client";
import { fetchCdnStorageConfig } from "@/lib/cdnConfig";
import { approvedMediaHosts, isApprovedMediaUrl } from "../../../../supabase/functions/_shared/mediaUrlPolicy";
import { coverImageFileName, coverImageMimeType, type CoverImageKind } from "../domain/coverPolicy";

/** Why an upload did not produce a usable cover. */
export type ReelCoverUploadCode = "provider_error" | "no_public_url" | "foreign_host";

/** An upload failure with a stable code: the provider's own text never travels. */
export class ReelCoverUploadError extends Error {
  readonly code: ReelCoverUploadCode;

  constructor(code: ReelCoverUploadCode) {
    super(`Reel cover upload failed: ${code}`);
    this.code = code;
  }
}

async function readAsBase64(file: File, mimeType: string): Promise<string> {
  // The data URL carries the sniffed type, so the endpoint reads the same type
  // the picker judged the file by.
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new ReelCoverUploadError("provider_error"));
    reader.readAsArrayBuffer(file);
  });
  const blob = new Blob([bytes], { type: mimeType });
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new ReelCoverUploadError("provider_error"));
    reader.readAsDataURL(blob);
  });
}

/**
 * The first bytes of the file.
 *
 * The header is what decides the image type, so the bytes are read before
 * anything is uploaded.
 */
export async function readFileHeader(file: File): Promise<Uint8Array> {
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(new ReelCoverUploadError("provider_error"));
    reader.readAsArrayBuffer(file.slice(0, 16));
  });
}

/**
 * The origins the upload response may point at.
 *
 * The CDN the uploader writes to, plus the public storage origin: the same
 * list the worker will fetch the cover from.
 */
async function approvedCoverHosts(): Promise<Set<string>> {
  const cdnOrigins: string[] = [];
  try {
    const config = await fetchCdnStorageConfig();
    if (typeof config.openinary?.serverUrl === "string") cdnOrigins.push(config.openinary.serverUrl);
  } catch {
    // An unreadable configuration leaves the list to the storage origin alone;
    // the worker refuses a cover it cannot place anyway.
  }
  return approvedMediaHosts({
    supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
    cdnOrigins,
  });
}

/**
 * Uploads the cover and returns its public HTTPS URL.
 *
 * Throws a {@link ReelCoverUploadError} with a stable code: the caller shows
 * the creator a translated sentence and keeps the post without a cover.
 */
export async function uploadReelCoverImage(file: File, kind: CoverImageKind): Promise<string> {
  const base64 = await readAsBase64(file, coverImageMimeType(kind));
  const { data, error } = await supabase.functions.invoke("cloudinary-upload", {
    body: {
      fileData: base64,
      fileName: coverImageFileName(file.name, kind),
      fileType: "image",
    },
  });
  if (error) throw new ReelCoverUploadError("provider_error");

  const payload = data as { success?: boolean; error?: string; url?: string } | null;
  if (!payload?.success) throw new ReelCoverUploadError("provider_error");

  const url = typeof payload.url === "string" ? payload.url.trim() : "";
  if (!url.startsWith("https://")) throw new ReelCoverUploadError("no_public_url");
  if (!isApprovedMediaUrl(url, await approvedCoverHosts())) throw new ReelCoverUploadError("foreign_host");
  return url;
}
