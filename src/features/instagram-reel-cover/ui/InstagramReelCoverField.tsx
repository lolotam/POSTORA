/**
 * The Reel cover image field.
 *
 * The creator picks a JPEG or PNG of at most 8 MB; it is uploaded through the
 * media upload path and the public URL is kept with the post. Nothing is sent
 * to Instagram until the post is published, and a cover that cannot be used is
 * simply left out: the Reel is published without it.
 *
 * The file is judged by its own bytes, so the picker and the upload endpoint
 * always agree on what is being uploaded.
 *
 * This file is the feature's composition point: it is the only one that knows
 * how the cover is uploaded.
 */

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Image } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  reelCoverRejection,
  sniffCoverImageKind,
  type ReelCoverRejection,
} from "../domain/coverPolicy";
import { readFileHeader, uploadReelCoverImage } from "../infrastructure/uploadReelCover";

export interface InstagramReelCoverFieldProps {
  /** The public URL of the chosen cover, empty when there is none. */
  coverUrl: string;
  onCoverUrlChange: (url: string) => void;
  /** The composer refuses the submission while an upload is in flight. */
  onUploadingChange?: (uploading: boolean) => void;
}

const INPUT_ID = "instagram-reel-cover-input";

export function InstagramReelCoverField({
  coverUrl,
  onCoverUrlChange,
  onUploadingChange,
}: InstagramReelCoverFieldProps) {
  const { t } = useTranslation("postsettings");
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rejectionMessage = (rejection: ReelCoverRejection): string =>
    rejection === "type"
      ? t("instagram.coverImageErrorType", "The cover must be a JPEG or PNG image.")
      : t("instagram.coverImageErrorSize", "The cover must be 8 MB or smaller.");

  const uploadChosenCover = async (file: File, kind: "jpeg" | "png") => {
    setError(null);
    setUploading(true);
    onUploadingChange?.(true);
    try {
      onCoverUrlChange(await uploadReelCoverImage(file, kind));
    } catch (uploadError) {
      // The reason belongs in the log as a code; the provider's own text and
      // the error object stay out of it, and the creator reads a sentence.
      const code = uploadError instanceof Error && "code" in uploadError
        ? String((uploadError as { code?: unknown }).code)
        : "unknown";
      console.error(`[instagram] Reel cover upload failed: ${code}`);
      setError(t("instagram.coverImageErrorUpload", "The cover image could not be uploaded."));
    } finally {
      setUploading(false);
      onUploadingChange?.(false);
    }
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // The same file may be chosen again after a refusal, so the input is reset.
    event.target.value = "";
    if (!file) return;

    const kind = sniffCoverImageKind(await readFileHeader(file));
    const rejection = reelCoverRejection({ name: file.name, type: file.type, size: file.size }, kind);
    if (rejection || !kind) {
      setError(rejectionMessage(rejection ?? "type"));
      return;
    }
    await uploadChosenCover(file, kind);
  };

  const removeCover = () => {
    setError(null);
    onCoverUrlChange("");
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={INPUT_ID} className="text-sm font-medium flex items-center gap-2">
        <Image className="w-4 h-4" />
        {t("instagram.coverImage", "Cover Image (optional)")}
      </Label>

      <input
        id={INPUT_ID}
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png"
        className="hidden"
        onChange={handleFileChange}
      />

      {coverUrl ? (
        <div className="flex items-center gap-3">
          <img
            src={coverUrl}
            alt={t("instagram.coverImageAlt", "Reel cover image")}
            className="h-16 w-16 rounded-md border object-cover"
          />
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()} disabled={uploading}>
              {t("instagram.coverImageReplace", "Replace cover image")}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={removeCover} disabled={uploading}>
              {t("instagram.coverImageRemove", "Remove cover")}
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()} disabled={uploading}>
          {uploading
            ? t("instagram.coverImageUploading", "Uploading the cover image...")
            : t("instagram.coverImageChoose", "Choose cover image")}
        </Button>
      )}

      <p className="text-xs text-muted-foreground">
        {t("instagram.coverImageHelp", "JPEG or PNG, up to 8 MB. This image is shown as the Reel's cover.")}
      </p>

      {error && (
        <p role="alert" data-testid="instagram-reel-cover-error" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
