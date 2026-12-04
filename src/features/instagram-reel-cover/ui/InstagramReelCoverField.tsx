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
 * The composer owns the pending upload, so a cover that finishes after the
 * field was replaced can no longer overwrite a newer one.
 *
 * This file is the feature's composition point: it is the only one that knows
 * how the cover is uploaded.
 */

import { useEffect, useRef, useState } from "react";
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

/** The owner of the pending cover upload. */
export interface CoverUploadCoordinator {
  /** Starts an upload and returns its identity. */
  start: () => number;
  /** Ends an upload; false when a newer one already owns the cover. */
  end: (operation: number) => boolean;
  /** Invalidates any in-flight upload (e.g. cover removed or field hidden). */
  invalidate?: () => void;
}

export interface InstagramReelCoverFieldProps {
  /** The public URL of the chosen cover, empty when there is none. */
  coverUrl: string;
  onCoverUrlChange: (url: string) => void;
  /** Without one the field owns its own pending state. */
  coordinator?: CoverUploadCoordinator;
}

const INPUT_ID = "instagram-reel-cover-input";

/** How long an upload may take before the creator is told it did not finish. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** The upload is abandoned after the timeout; the late answer is dropped. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("cover_upload_timeout")), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function InstagramReelCoverField({
  coverUrl,
  onCoverUrlChange,
  coordinator,
}: InstagramReelCoverFieldProps) {
  const { t } = useTranslation("postsettings");
  const inputRef = useRef<HTMLInputElement>(null);
  const operationRef = useRef(0);
  const activeExternalOpRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const coordinatorRef = useRef(coordinator);
  coordinatorRef.current = coordinator;
  const onCoverUrlChangeRef = useRef(onCoverUrlChange);
  onCoverUrlChangeRef.current = onCoverUrlChange;
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const invalidatePending = () => {
    operationRef.current += 1;
    if (activeExternalOpRef.current !== null) {
      const op = activeExternalOpRef.current;
      activeExternalOpRef.current = null;
      if (coordinatorRef.current?.invalidate) {
        coordinatorRef.current.invalidate();
      } else {
        coordinatorRef.current?.end(op);
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // Only guard local state updates after unmount (e.g. Step 2 -> Step 3);
      // the composer's coordinator owns the in-flight upload across step transitions.
      mountedRef.current = false;
    };
  }, []);

  const rejectionMessage = (rejection: ReelCoverRejection): string =>
    rejection === "type"
      ? t("instagram.coverImageErrorType", "The cover must be a JPEG or PNG image.")
      : t("instagram.coverImageErrorSize", "The cover must be 8 MB or smaller.");

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // The same file may be chosen again after a refusal, so the input is reset.
    event.target.value = "";
    if (!file) return;

    const activeCoordinator = coordinatorRef.current;
    const localOp = ++operationRef.current;
    const operation = activeCoordinator?.start();
    activeExternalOpRef.current = operation ?? null;
    setError(null);
    setUploading(true);
    let url: string | null = null;
    let failureMessage: string | null = null;
    try {
      // Reading the header can fail too (the file was removed, the drive went
      // away), so it belongs inside the same guarded operation as the upload.
      const kind = sniffCoverImageKind(await readFileHeader(file));
      const rejection = reelCoverRejection({ name: file.name, type: file.type, size: file.size }, kind);
      if (!kind || rejection) {
        failureMessage = rejectionMessage(rejection ?? "type");
      } else {
        url = await withTimeout(uploadReelCoverImage(file, kind), UPLOAD_TIMEOUT_MS);
      }
    } catch (uploadError) {
      // The reason belongs in the log as a code; the provider's own text and
      // the error object stay out of it, and the creator reads a sentence.
      const code = uploadError instanceof Error && "code" in uploadError
        ? String((uploadError as { code?: unknown }).code)
        : "unknown";
      console.error(`[instagram] Reel cover upload failed: ${code}`);
      failureMessage = t("instagram.coverImageErrorUpload", "The cover image could not be uploaded.");
    }
    // Always settle the coordinator and local uploading flag when this is still the latest
    // local operation so an external invalidation never leaves the input permanently disabled.
    const externalCurrent =
      activeCoordinator && operation !== undefined ? activeCoordinator.end(operation) : true;
    const localCurrent = operationRef.current === localOp;
    if (localCurrent) {
      activeExternalOpRef.current = null;
      if (mountedRef.current) setUploading(false);
    }
    // With a coordinator, an upload started before Step 2 -> Step 3 unmount may still
    // commit its cover URL once it finishes; without one, unmount abandons it.
    const isCurrent = (activeCoordinator ? externalCurrent : mountedRef.current) && localCurrent;
    if (!isCurrent) return;
    if (mountedRef.current && failureMessage) setError(failureMessage);
    if (url) onCoverUrlChangeRef.current(url);
  };

  const removeCover = () => {
    invalidatePending();
    setUploading(false);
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
        disabled={uploading}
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
            <Button type="button" variant="ghost" size="sm" onClick={removeCover}>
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
