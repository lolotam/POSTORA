import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { FolderOpen, Image as ImageIcon } from "lucide-react";
import { ImageGenerator } from "./ImageGenerator";
import { MediaLibraryPicker } from "./MediaLibraryPicker";
import { StockMediaPicker, type SelectedMedia } from "./StockMediaPicker";
import type { UploadedFile } from "@/hooks/usePostForm";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";

/** Uploads a stock file to the media storage and settles its progress. */
async function uploadStockMediaToStorage(
  setFiles: React.Dispatch<React.SetStateAction<UploadedFile[]>>,
  uploadFile: UploadedFile,
  externalUrl: string,
  source: string,
): Promise<void> {
  try {
    setFiles((prev) =>
      prev.map((entry) =>
        entry.id === uploadFile.id ? { ...entry, uploadProgress: 30 } : entry
      )
    );

    const extension =
      uploadFile.fileType === "video" ? "mp4" : uploadFile.fileType === "gif" ? "gif" : "jpg";
    const fileName = "stock-" + source + "-" + Date.now() + "." + extension;

    const { supabase } = await import("@/integrations/supabase/client");
    const { data, error } = await supabase.functions.invoke("cloudinary-upload", {
      body: {
        externalUrl,
        fileName,
        fileType: uploadFile.fileType,
      },
    });

    if (error) {
      throw new Error(await readUploadError(error));
    }

    if (!data?.success) {
      throw new Error(data?.error || "Upload failed");
    }

    setFiles((prev) =>
      prev.map((entry) =>
        entry.id === uploadFile.id
          ? {
              ...entry,
              uploadProgress: 100,
              uploaded: true,
              storagePath: data.mediaFileId, // Database UUID for media_file_ids
              cloudinaryUrl: data.url,
              cloudinaryPublicId: data.publicId,
            }
          : entry
      )
    );

    console.log("[StockMedia] Uploaded " + source + " media, mediaFileId: " + data.mediaFileId);
  } catch (error) {
    console.error("Stock media upload error:", error);
    // Remove the failed file
    setFiles((prev) => prev.filter((entry) => entry.id !== uploadFile.id));
  }
}

/** The failure the storage reports when it refuses an upload. */
interface UploadFailure {
  message: string;
  context?: { json: () => Promise<unknown> };
}

/** The message of the body the storage answered with, when it carries one. */
function errorMessageFrom(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.error === "string") return record.error;
  if (typeof record.message === "string") return record.message;
  return null;
}

/** Reads the message the storage returned with the failed upload. */
async function readUploadError(error: UploadFailure): Promise<string> {
  const fallback = "Upload failed";
  try {
    if (!error.context) return error.message || fallback;
    return errorMessageFrom(await error.context.json()) ?? error.message ?? fallback;
  } catch {
    return error.message || fallback;
  }
}

interface ComposerMediaActionsProps {
  setFiles: React.Dispatch<React.SetStateAction<UploadedFile[]>>;
  uploadFileToStorage: (file: UploadedFile) => Promise<void>;
  user: { id: string } | null;
  currentFileCount?: number;
  onMediaAdded?: () => void;
}

/**
 * The pickers of the media area: the media library, the stock library and the
 * AI image generator.
 *
 * They sit in the header of the drop area, next to the media counter, so the
 * creator adds media without leaving the place where the media shows up. The
 * keyboard shortcuts that open them live here, next to the pickers they
 * open: Cmd/Ctrl+4 for the library and 5 for the stock library.
 */
export function ComposerMediaActions({
  setFiles,
  uploadFileToStorage,
  user,
  currentFileCount = 0,
  onMediaAdded,
}: ComposerMediaActionsProps) {
  const { t } = useTranslation("postmedia");
  const { flags } = useFeatureFlags();
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);
  const [isStockPickerOpen, setIsStockPickerOpen] = useState(false);

  useEffect(() => {
    const handleKeyboardShortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;

      if (event.key === "4") {
        event.preventDefault();
        setIsLibraryOpen(true);
        return;
      }
      if (event.key === "5" && flags.stockUpload) {
        event.preventDefault();
        setIsStockPickerOpen(true);
      }
    };
    window.addEventListener("keydown", handleKeyboardShortcut);
    return () => window.removeEventListener("keydown", handleKeyboardShortcut);
  }, [flags.stockUpload]);

  const handleMediaLibrarySelect = (selectedFiles: UploadedFile[]) => {
    setFiles((prev) => [...prev, ...selectedFiles].slice(0, 10));
    if (selectedFiles.length > 0) onMediaAdded?.();
  };

  const handleStockMediaSelect = async (media: SelectedMedia) => {
    if (!user) return;

    try {
      const fileType: "image" | "video" | "gif" = media.type;

      // For videos the preview has to be the mp4 itself: a thumbnail would
      // leave the video preview black.
      const previewUrl =
        fileType === "video"
          ? media.url
          : fileType === "gif"
            ? media.url
            : (media.thumbnailUrl || media.url);

      const newFile: UploadedFile = {
        id: "stock-" + media.source + "-" + Date.now(),
        file: null as unknown as File, // External URL-based media
        previewUrl,
        fileType,
        uploadProgress: 0,
        uploaded: false,
        cloudinaryUrl: media.url, // Temporary - will be replaced after upload
        mediaSource: media.source,
        // Pass Unsplash attribution if available
        photographerName: media.photographerName,
        photographerUrl: media.photographerUrl,
        unsplashUrl: media.unsplashUrl,
      };

      setFiles((prev) => [...prev, newFile].slice(0, 10));
      onMediaAdded?.();
      await uploadStockMediaToStorage(setFiles, newFile, media.url, media.source);
    } catch (error) {
      console.error("Failed to add stock media:", error);
    }
  };

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex flex-wrap items-center gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setIsLibraryOpen(true)}
              className="h-7 gap-1.5 text-xs"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              {t("uploadMethod.libraryLabel", "Library")}
              <span className="text-[10px] text-muted-foreground">{"\u23184"}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="max-w-[220px]">
            <p>{t("uploadMethod.libraryDesc", "Pick from the media you already uploaded")}</p>
          </TooltipContent>
        </Tooltip>
        {flags.stockUpload && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setIsStockPickerOpen(true)}
                className="h-7 gap-1.5 text-xs"
              >
                <ImageIcon className="h-3.5 w-3.5" />
                {t("uploadMethod.stockLabel", "Stock")}
                <span className="text-[10px] text-muted-foreground">{"\u23185"}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[220px]">
              <p>{t("uploadMethod.stockDesc", "Browse free images and videos")}</p>
            </TooltipContent>
          </Tooltip>
        )}
        {flags.aiImage && (
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="inline-flex">
                <ImageGenerator
                  onImageGenerated={async (imageUrl, imageBlob) => {
                    if (!user) return;
                    const file = new File([imageBlob], "ai-generated-" + Date.now() + ".png", { type: "image/png" });
                    const newFile: UploadedFile = {
                      id: String(Date.now()),
                      file,
                      previewUrl: imageUrl,
                      fileType: "image",
                      uploadProgress: 0,
                      uploaded: false,
                    };
                    setFiles((prev) => [...prev, newFile].slice(0, 10));
                    onMediaAdded?.();
                    await uploadFileToStorage(newFile);
                  }}
                  buttonClassName="h-7 gap-1.5 px-2 text-xs"
                />
              </div>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="max-w-[220px]">
              <p>{t("uploadMethod.aiDesc", "Generate unique images with AI")}</p>
            </TooltipContent>
          </Tooltip>
        )}

      {/* The pickers mount only when they open, so the composer never loads
          the media library the creator did not ask for. */}
        {isLibraryOpen && (
          <MediaLibraryPicker
            open
            onOpenChange={setIsLibraryOpen}
            onSelect={handleMediaLibrarySelect}
            maxFiles={10}
            currentFileCount={currentFileCount}
          />
        )}

        {isStockPickerOpen && (
          <StockMediaPicker
            open
            onOpenChange={setIsStockPickerOpen}
            onSelect={handleStockMediaSelect}
          />
        )}
      </div>
    </TooltipProvider>
  );
}