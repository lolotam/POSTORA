import { resolveAiImageResponse } from "@/lib/aiGenerationJobWatcher";
import { useState, useRef, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { supabase } from "@/integrations/supabase/client";
import { ImagePlus, Loader2, Upload, Sparkles, Download, FolderOpen, X, Image, ImageIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { compressImage } from "@/lib/imageUtils";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { handleAIError } from "@/lib/aiErrorHandler";
import { MediaLibraryPicker } from "./MediaLibraryPicker";
import { StockMediaPicker, SelectedMedia } from "./StockMediaPicker";
import { ResolvedModelCards } from "@/components/ai/ResolvedModelCards";
import { useResolvedImageModels } from "@/hooks/useResolvedImageModels";
import { UploadedFile } from "@/hooks/usePostForm";
import { useAiImageAccess } from "@/hooks/useAiImageAccess";
import { useAiImageSource, type AiImageSourceChoice } from "@/hooks/useAiImageSource";
import { ToastAction } from "@/components/ui/toast";
import { RateLimitIndicator } from "./RateLimitIndicator";
import {
  AI_IMAGE_TRIAL_EXHAUSTED,
  aiImageErrorHadNoResponse,
  readAiImageInvokeError,
} from "@/lib/aiImageErrors";
import { trialExhaustedToast } from "@/components/ai/aiImageTrialToast";
import { DraggableReferenceImage, ReferenceImage, ReferenceType } from "./DraggableReferenceImage";
import { ReferencePresets } from "./ReferencePresets";
import { Icon3D, GradientHeading, Reveal, GradientDivider, GradientRingCard } from "@/components/fx";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  horizontalListSortingStrategy,
} from "@dnd-kit/sortable";

interface ImageGeneratorProps {
  onImageGenerated: (imageUrl: string, imageBlob: Blob) => void;
  buttonClassName?: string;
}

// Models that take significantly longer (1-2 min) — used to show a notice
// and to extend the client-side wait without aborting the request.
const SLOW_MODELS = new Set(["openai/gpt-image-2", "gpt_image_2"]);

// All aspect ratios available
const allAspectRatios = [
  { value: "1:1", label: "Square (1:1)", width: 1024, height: 1024 },
  { value: "16:9", label: "Landscape (16:9)", width: 1920, height: 1080 },
  { value: "9:16", label: "Portrait (9:16)", width: 1080, height: 1920 },
  { value: "4:5", label: "Portrait (4:5)", width: 1080, height: 1350 },
  { value: "4:3", label: "Standard (4:3)", width: 1440, height: 1080 },
  { value: "2:3", label: "Vertical (2:3)", width: 1080, height: 1620 },
];

// Platform-specific supported aspect ratios
const platformAspectRatios: Record<string, string[]> = {
  all: ["1:1", "16:9", "9:16", "4:5", "4:3", "2:3"],
  youtube: ["16:9"],
  tiktok: ["9:16"],
  instagram: ["1:1", "4:5", "9:16", "16:9"],
  facebook: ["1:1", "4:5", "16:9", "9:16"],
  twitter: ["16:9", "1:1"],
  linkedin: ["1:1", "16:9", "9:16"],
  pinterest: ["2:3", "1:1"],
};

const platformOptions = [
  { value: "all", label: "All Platforms" },
  { value: "youtube", label: "YouTube" },
  { value: "tiktok", label: "TikTok" },
  { value: "instagram", label: "Instagram" },
  { value: "facebook", label: "Facebook" },
  { value: "twitter", label: "Twitter/X" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "pinterest", label: "Pinterest" },
];

const MAX_REFERENCE_IMAGES = 5;

// References travel inline in the request body, so a photo straight off a phone
// would be several megabytes of base64 and be rejected before it reaches a
// model. 1536px is more detail than a style or content reference needs.
const REFERENCE_MAX_EDGE = 1536;
const REFERENCE_QUALITY = 0.85;

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsDataURL(blob);
  });
}

export function ImageGenerator({ onImageGenerated, buttonClassName }: ImageGeneratorProps) {
  const { t } = useTranslation("postmedia");
  const [open, setOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [selectedPlatform, setSelectedPlatform] = useState("all");
  const [aspectRatio, setAspectRatio] = useState("1:1");
  const [referenceImages, setReferenceImages] = useState<ReferenceImage[]>([]);
  const [generatedImage, setGeneratedImage] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);
  const [isStockPickerOpen, setIsStockPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();
  const { profile } = useAuth();
  const access = useAiImageAccess();
  const { refresh: refreshAccess } = access;
  const {
    connected: byoConnected,
    saved: savedSource,
    loadError: sourceLoadError,
    isLoading: sourceLoading,
    reload: reloadSource,
  } = useAiImageSource();

  // The server owns the limits; the screen only mirrors what it was told.
  // An admin bypasses every window and the trial, so nothing is shown.
  const isAdmin = access.mode === "admin";
  // A 403 from the server switches the screen to the locked state at once;
  // the next refresh confirms it.
  const [trialLockedByServer, setTrialLockedByServer] = useState(false);
  const isTrialLocked = access.isTrialLocked || trialLockedByServer;

  /**
   * Reads the access again, and counts the read.
   *
   * The count is what makes the lock liftable: the hook answers the same
   * value when nothing changed, so an effect that watched the value alone
   * would never run again after a refusal. Every read bumps the count, and
   * the effect below then sees the fresh answer.
   */
  const [accessReads, setAccessReads] = useState(0);
  const readAccess = useCallback(async () => {
    await refreshAccess();
    setAccessReads((count) => count + 1);
  }, [refreshAccess]);

  useEffect(() => {
    // The server is the authority: when a fresh read says the trial is open
    // again, the lock from the last refusal is lifted.
    if (!access.isTrialLocked) setTrialLockedByServer(false);
  }, [accessReads, access.isTrialLocked]);

  // Which account may pay. The saved row is the default; a pick in this
  // session wins until the user picks something else.
  const [sourceChoice, setSourceChoice] = useState<"automatic" | AiImageSourceChoice | null>(null);
  const source = sourceChoice ?? savedSource.imageSource ?? "automatic";
  const [byoModelChoice, setByoModelChoice] = useState<string | null>(null);
  const byoModel = byoModelChoice ?? savedSource.byoModelId ?? "";
  // The own account spends nothing of the plan, so the trial and the plan
  // windows do not apply to it.
  const usesOwnAccount = source === "byo";
  // The window is closed (hourly or daily). The server refuses the request,
  // so the screen says when it opens again instead of offering an upgrade.
  const windowBlockReason = access.window?.blockReason ?? null;
  const isWindowBlocked = !isAdmin && windowBlockReason !== null;
  // The locks only apply to the plan-paid source.
  const isPlanLocked = isTrialLocked && !usesOwnAccount;
  const isPlanWindowBlocked = isWindowBlocked && !usesOwnAccount;

  // The own-account models, read from the user's own Higgsfield account.
  const [ownModels, setOwnModels] = useState<{ id: string; name: string }[]>([]);
  const [ownModelsLoading, setOwnModelsLoading] = useState(false);
  const [ownModelsFailed, setOwnModelsFailed] = useState(false);

  useEffect(() => {
    if (!usesOwnAccount) return;
    let cancelled = false;
    setOwnModelsLoading(true);
    setOwnModelsFailed(false);
    void supabase.functions
      .invoke("higgsfield-oauth", { body: { action: "list_image_models" } })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error || !data || data.error) {
          setOwnModels([]);
          setOwnModelsFailed(true);
          return;
        }
        const models = Array.isArray(data.models) ? (data.models as { id: string; name: string }[]) : [];
        setOwnModels(models.filter((model) => typeof model?.id === "string"));
      })
      .catch(() => {
        if (cancelled) return;
        setOwnModels([]);
        setOwnModelsFailed(true);
      })
      .finally(() => {
        if (!cancelled) setOwnModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [usesOwnAccount]);

  const handleSourceChange = (value: "automatic" | AiImageSourceChoice) => {
    // The pick is for THIS generation only. The saved default belongs to the
    // Settings card: a per-call choice must never rewrite it, or a user who
    // tries one image on their own account would silently change every later
    // image too.
    // "Automatic" has no row: the server then keeps the legacy routing.
    setSourceChoice(value);
  };

  const handleByoModelChange = (modelId: string) => {
    // For this generation only, like the source pick above.
    setByoModelChoice(modelId);
  };

  // The request id of the attempt in flight. A retry after a network failure
  // must reuse it (the server may have admitted the first one), while any
  // answer or a changed form starts a new attempt.
  const pendingRequestRef = useRef<{ id: string; signature: string; retryable: boolean } | null>(null);

  // DnD sensors for drag-and-drop
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const { tiers } = useResolvedImageModels();
  // Reference images are always offered now. Which model runs is decided
  // server-side, and sanitizeParams drops the parameter for models that do not
  // declare it, so gating the input on a client-side guess is both impossible
  // and unnecessary.
  const supportsReference = true;

  // Get filtered aspect ratios based on selected platform
  const filteredAspectRatios = allAspectRatios.filter((ratio) =>
    platformAspectRatios[selectedPlatform]?.includes(ratio.value)
  );

  // Reset aspect ratio when platform changes if current ratio is not supported
  const handlePlatformChange = (platform: string) => {
    setSelectedPlatform(platform);
    const supportedRatios = platformAspectRatios[platform] || [];
    if (!supportedRatios.includes(aspectRatio)) {
      setAspectRatio(supportedRatios[0] || "1:1");
    }
  };

  // Generate unique ID for reference images
  const generateRefId = () => `ref-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  const handleReferenceUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    const remainingSlots = MAX_REFERENCE_IMAGES - referenceImages.length;
    const filesToProcess = Array.from(files).slice(0, remainingSlots);

    // Cleared before the awaits below, so re-picking the same file still fires
    // a change event while this handler is still running.
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }

    for (const file of filesToProcess) {
      try {
        const compressed = await compressImage(file, REFERENCE_QUALITY, REFERENCE_MAX_EDGE, REFERENCE_MAX_EDGE);
        const url = await readAsDataUrl(compressed);
        setReferenceImages(prev => {
          if (prev.length >= MAX_REFERENCE_IMAGES) return prev;
          return [...prev, { id: generateRefId(), url, type: "style" as ReferenceType }];
        });
      } catch {
        toast({
          title: t("imageGen.toastReadError", "Could not read that image"),
          description: file.name,
          variant: "destructive",
        });
      }
    }
  };

  const handleLibrarySelect = (files: UploadedFile[]) => {
    const remainingSlots = MAX_REFERENCE_IMAGES - referenceImages.length;
    const filesToAdd = files.slice(0, remainingSlots);
    
    setReferenceImages(prev => [
      ...prev,
      ...filesToAdd.map(f => ({
        id: generateRefId(),
        url: f.previewUrl || f.cloudinaryUrl || "",
        type: "style" as ReferenceType,
      }))
    ].slice(0, MAX_REFERENCE_IMAGES));
    
    setIsLibraryOpen(false);
  };

  const removeReferenceImage = useCallback((id: string) => {
    setReferenceImages(prev => prev.filter(img => img.id !== id));
  }, []);

  const handleReferenceTypeChange = useCallback((id: string, type: ReferenceType) => {
    setReferenceImages(prev => prev.map(img => 
      img.id === id ? { ...img, type } : img
    ));
  }, []);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      setReferenceImages(prev => {
        const oldIndex = prev.findIndex(img => img.id === active.id);
        const newIndex = prev.findIndex(img => img.id === over.id);
        return arrayMove(prev, oldIndex, newIndex);
      });
    }
  }, []);

  const handleStockMediaSelect = (media: SelectedMedia) => {
    const remainingSlots = MAX_REFERENCE_IMAGES - referenceImages.length;
    if (remainingSlots <= 0) return;
    
    // Use thumbnailUrl for reference images (smaller size for AI reference)
    const imageUrl = media.thumbnailUrl || media.url;
    setReferenceImages(prev => [...prev, {
      id: generateRefId(),
      url: imageUrl,
      type: "style" as ReferenceType,
    }].slice(0, MAX_REFERENCE_IMAGES));
    setIsStockPickerOpen(false);
  };

  // What makes an attempt different from the last one. The request id is tied
  // to it: a changed form is a new request, never a replay of the old one.
  const currentFormSignature = useCallback(
    // The billing source and the model belong to the signature: the same
    // prompt on another account is another request, and it must never reuse
    // the request id of the previous one.
    () => JSON.stringify([
      prompt,
      aspectRatio,
      selectedPlatform,
      source,
      byoModel,
      referenceImages.map((r) => [r.id, r.type]),
    ]),
    [prompt, aspectRatio, selectedPlatform, source, byoModel, referenceImages],
  );

  /**
   * The request id to send. A retry of an attempt the server never answered
   * keeps the id (that attempt may have been admitted), while an answered
   * attempt or a changed form starts a new one.
   */
  const requestIdForAttempt = useCallback(() => {
    const signature = currentFormSignature();
    const pending = pendingRequestRef.current;
    if (pending && pending.signature === signature && pending.retryable) return pending.id;
    const id = crypto.randomUUID();
    pendingRequestRef.current = { id, signature, retryable: false };
    return id;
  }, [currentFormSignature]);

  /** The moment the closed window opens again, in the user's own time. */
  const formatRetryTime = useCallback(() => {
    const retryAt = access.retryAt;
    if (!retryAt) return "";
    return retryAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }, [access.retryAt]);
  const handleGenerate = async () => {
    // The saved source is not resolved yet: sending no source would route
    // the request through the plan admission and spend the user's trial or
    // plan entitlement instead of their own account.
    if (sourceLoading) {
      toast({
        title: t("imageGen.sourceStillLoading", "Still loading your image source"),
        description: t("imageGen.sourceStillLoadingDesc", "One moment, then try again."),
        variant: "destructive",
      });
      return;
    }

    if (!prompt.trim()) {
      toast({
        title: t("imageGen.toastEnterPrompt", "Enter a prompt"),
        description: t("imageGen.toastDescribePrompt", "Describe the image you want to generate."),
        variant: "destructive",
      });
      return;
    }

    // The own account needs a model of its own; the server would answer 400,
    // so the screen asks for it first.
    if (usesOwnAccount && !byoModel) {
      toast({
        title: t("imageGen.byoModelRequired", "Pick a model"),
        description: t("imageGen.byoModelRequiredDesc", "Choose one of your own Higgsfield models first."),
        variant: "destructive",
      });
      return;
    }

    setIsGenerating(true);
    setGeneratedImage(null);

    try {
      const selectedRatio = allAspectRatios.find((r) => r.value === aspectRatio);

      // Prepare reference images for the API
      const referenceImagesData = referenceImages.map((ref, idx) => ({
        url: ref.url,
        type: ref.type,
        priority: idx + 1,
      }));

      const requestId = requestIdForAttempt();

      const { data: raw, error } = await supabase.functions.invoke("generate-image", {
        body: {
          prompt,
          aspectRatio,
          async: true,
          request_id: requestId,
          // "Automatic" sends no source, so the server keeps its legacy routing.
          source: source === "automatic" ? undefined : source,
          model: usesOwnAccount ? byoModel : undefined,
          referenceImage: supportsReference && referenceImages.length > 0 ? referenceImages[0].url : undefined,
          referenceImages: supportsReference && referenceImages.length > 0 ? referenceImagesData : undefined,
          width: selectedRatio ? selectedRatio.width : 1024,
          height: selectedRatio ? selectedRatio.height : 1024,
        },
      });

      // Debug: log full response so we can see exactly what the edge function returned
      console.log('[ImageGenerator] generate-image raw response', { raw, error });

      if (error) {
        console.error("Image generation error:", error);

        // A call that never reached the function was never admitted, so the
        // same request id may be sent again; the server admits it once.
        if (aiImageErrorHadNoResponse(error)) {
          if (pendingRequestRef.current) pendingRequestRef.current.retryable = true;
        }

        const failure = await readAiImageInvokeError(error);
        const status = failure.status;
        const actualError = failure.message || "Unknown error";

        // The Free lifetime trial is spent: lock the screen and offer the
        // upgrade. A rate limit must never look like this.
        if (failure.code === AI_IMAGE_TRIAL_EXHAUSTED) {
          setTrialLockedByServer(true);
          void refreshAccess();
          toast(
            trialExhaustedToast({
              title: t("imageGen.trialExhaustedTitle", "Free AI images used up"),
              description: actualError,
              upgradeLabel: t("imageGen.upgradeToUse", "Upgrade to use"),
            }),
          );
          return;
        }

        // The own account is not connected. The selector is not changed
        // behind the user's back; the toast points at the place where the
        // account is connected.
        if (failure.code === "ai_byo_not_connected") {
          toast({
            title: t("imageGen.byoNotConnectedTitle", "Higgsfield account not connected"),
            description: t("imageGen.byoNotConnectedDesc", "Connect your own Higgsfield account in Settings, then try again."),
            variant: "destructive",
            action: (
              <ToastAction
                altText={t("imageGen.openSettings", "Open Settings")}
                onClick={() => window.location.assign("/settings")}
              >
                {t("imageGen.openSettings", "Open Settings")}
              </ToastAction>
            ),
          });
          return;
        }

        if (status === 401 || actualError.toLowerCase().includes("invalid jwt") || actualError.toLowerCase().includes("unauthorized")) {
          handleAIError({ status: 401, message: "Session expired. Please refresh and try again." }, "Image generation");
          return;
        }
        if (status === 402 || actualError.toLowerCase().includes("credits")) {
          handleAIError({ status: 402, message: actualError }, "Image generation");
          return;
        }
        if (status === 429 || failure.code === "ai_rate_limited" || actualError.toLowerCase().includes("rate limit")) {
          // The window opens again on its own; no upgrade is offered here.
          void refreshAccess();
          handleAIError({ status: 429, message: t("imageGen.tooManyRequests", "Too many requests. Please wait a moment and try again.") }, "Image generation");
          return;
        }

        toast({
          title: t("imageGen.toastFailed", "Image generation Failed"),
          description: actualError,
          variant: "destructive",
        });
        return;
      }

      const data = await resolveAiImageResponse(raw);

      // New structured failure shape from edge function (returns 200 with success:false)
      if (data && data.success === false) {
        const code = data.error_code as string | undefined;
        const message = (data.message as string | undefined) || "Image generation failed";
        console.error("[ImageGenerator] structured failure", { code, message, data });
        if (code === "ai_byo_not_connected") {
          toast({
            title: t("imageGen.byoNotConnectedTitle", "Higgsfield account not connected"),
            description: t("imageGen.byoNotConnectedDesc", "Connect your own Higgsfield account in Settings, then try again."),
            variant: "destructive",
            action: (
              <ToastAction
                altText={t("imageGen.openSettings", "Open Settings")}
                onClick={() => window.location.assign("/settings")}
              >
                {t("imageGen.openSettings", "Open Settings")}
              </ToastAction>
            ),
          });
        } else if (code === AI_IMAGE_TRIAL_EXHAUSTED) {
          setTrialLockedByServer(true);
          void refreshAccess();
          toast(
            trialExhaustedToast({
              title: t("imageGen.trialExhaustedTitle", "Free AI images used up"),
              description: message,
              upgradeLabel: t("imageGen.upgradeToUse", "Upgrade to use"),
            }),
          );
        } else if (code === "ai_credits_exhausted" || code === "ai_quota_exhausted") {
          handleAIError({ status: 402, message }, "Image generation");
        } else if (code === "ai_rate_limited") {
          void refreshAccess();
          handleAIError({ status: 429, message }, "Image generation");
        } else {
          toast({
            title: t("imageGen.toastFailed", "Image generation Failed"),
            description: message,
            variant: "destructive",
          });
        }
        return;
      }

      if (data?.error) {
        const providerError = String(data.error);
        const errorMsg = providerError.toLowerCase();
        if (errorMsg.includes("401") || errorMsg.includes("unauthorized")) {
          handleAIError({ status: 401, message: providerError }, "Image generation");
        } else if (errorMsg.includes("402") || errorMsg.includes("credits")) {
          handleAIError({ status: 402, message: providerError }, "Image generation");
        } else if (errorMsg.includes("429") || errorMsg.includes("rate limit")) {
          handleAIError({ status: 429, message: providerError }, "Image generation");
        } else {
          throw new Error(providerError);
        }
        return;
      }

      if (typeof data?.imageUrl === "string") {
        const imageUrl = data.imageUrl;
        setGeneratedImage(imageUrl);
        toast({
          title: t("imageGen.toastSuccess", "Image generated!"),
          description: t("imageGen.toastSuccessDesc", "Your AI image is ready. Click 'Use Image' to add it to your post."),
        });
        // The windows and the trial moved: read them again.
        void refreshAccess();
      }
    } catch (error) {
      handleAIError(error, "Image generation");
    } finally {
      setIsGenerating(false);
    }
  };

  const handleUseImage = async () => {
    if (!generatedImage) return;

    try {
      // Convert base64 to blob
      const response = await fetch(generatedImage);
      const blob = await response.blob();

      onImageGenerated(generatedImage, blob);
      setOpen(false);
      resetForm();

      toast({
        title: t("imageGen.toastAdded", "Image added!"),
        description: t("imageGen.toastAddedDesc", "The generated image has been added to your post."),
      });
    } catch (error) {
      toast({
        title: t("imageGen.toastAddFailed", "Failed to add image"),
        description: t("imageGen.toastAddFailedDesc", "Could not process the generated image."),
        variant: "destructive",
      });
    }
  };

  const handleDownload = () => {
    if (!generatedImage) return;

    const link = document.createElement("a");
    link.href = generatedImage;
    link.download = `generated-image-${Date.now()}.png`;
    link.click();
  };

  const resetForm = () => {
    setPrompt("");
    setSelectedPlatform("all");
    setAspectRatio("1:1");
    setReferenceImages([]);
    setGeneratedImage(null);
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Opening the dialog is a fresh look at the access: the trial may
          // have been reset, or spent, since the last read.
          if (next) void readAccess();
        }}
      >
        <DialogTrigger asChild>
          <Button 
            variant="outline" 
            size="sm" 
            className={cn(
              "gap-1.5 whitespace-nowrap h-7 px-2 text-xs group transition-all duration-300",
              "hover:!bg-primary hover:!text-primary-foreground hover:!border-primary hover:shadow-md hover:scale-105",
              buttonClassName
            )}
          >
            <Sparkles className="w-3 h-3 transition-transform duration-300 group-hover:rotate-12 group-hover:scale-110" />
            {t("imageGen.generateWithAi", "Generate with AI")}
          </Button>
        </DialogTrigger>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto bg-card border-border/50 shadow-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3 group">
              <Icon3D icon={Sparkles} variant="violet" size="sm" />
              <GradientHeading as="h2" size="lg" preset="sky-violet-pink" className="!text-2xl md:!text-3xl">
                {t("imageGen.title", "AI Image Generator")}
              </GradientHeading>
              {/* An admin pays no plan entitlement, so there is nothing to show. */}
              {!isAdmin && !usesOwnAccount && access.window?.limitHour != null && (
                <RateLimitIndicator
                  limitPerHour={access.window.limitHour}
                  limitPerDay={access.window.limitDay ?? 0}
                  remainingHour={Math.max(0, access.window.limitHour - (access.window.usedHour ?? 0))}
                  remainingDay={Math.max(0, (access.window.limitDay ?? 0) - (access.window.usedDay ?? 0))}
                  resetTimeHour={access.retryAt}
                  resetTimeDay={access.retryAt}
                  label={t("imageGen.rateLimitLabel", "Image Generation")}
                  compact
                  className="ms-auto"
                />
              )}
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-6 pt-4">
            {/* The Free lifetime trial is spent: the form stays visible, locked. */}
            {isPlanLocked && (
              <Reveal>
                <GradientRingCard variant="rose" hoverLift={false} ringIntensity="subtle" innerClassName="p-3 space-y-2">
                  <p className="text-sm font-medium text-rose-700 dark:text-rose-300">
                    {t("imageGen.trialExhaustedTitle", "Free AI images used up")}
                  </p>
                  <p className="text-xs text-rose-600/80 dark:text-rose-300/80">
                    {t("imageGen.trialExhaustedDesc", "You have used all {{count}} free AI images. Upgrade to keep generating images.", { count: access.trial?.limit ?? 0 })}
                  </p>
                  <a
                    href="/pricing"
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:text-primary/80"
                  >
                    {t("imageGen.upgradeToUse", "Upgrade to use")}
                  </a>
                  {byoConnected ? (
                    <p className="text-xs text-rose-600/80 dark:text-rose-300/80">
                      {t("imageGen.switchToOwnAccount", "Switch the image source to your own Higgsfield account to keep generating.")}
                    </p>
                  ) : (
                    <a
                      href="/settings"
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:text-primary/80"
                    >
                      {t("imageGen.connectInSettings", "Connect Higgsfield in Settings to keep generating with your own account.")}
                    </a>
                  )}
                </GradientRingCard>
              </Reveal>
            )}

            {/* The plan window is closed. It opens again on its own, so no upgrade. */}
            {!isPlanLocked && isPlanWindowBlocked && (
              <Reveal>
                <GradientRingCard variant="rose" hoverLift={false} ringIntensity="subtle" innerClassName="p-3">
                  <p className="text-sm font-medium text-rose-700 dark:text-rose-300">
                    {windowBlockReason === "daily"
                      ? t("imageGen.dailyLimitReached", "You've reached your daily image generation limit.")
                      : t("imageGen.hourlyLimitReached", "You've reached your hourly image generation limit.")}
                  </p>
                  <p className="text-xs text-rose-600/80 dark:text-rose-300/80 mt-1">
                    {access.retryAt
                      ? t("imageGen.tryAgainAt", "Try again at {{time}}.", { time: formatRetryTime() })
                      : t("imageGen.waitReset", "Please wait for it to reset before generating more images.")}
                  </p>
                </GradientRingCard>
              </Reveal>
            )}

            {/* The Free trial counter: how many of the lifetime images are left. */}
            {!isAdmin && !usesOwnAccount && access.mode === "trial" && access.trial && !isPlanLocked && (
              <p className="text-xs text-muted-foreground">
                {t("imageGen.trialRemaining", "{{remaining}} of {{limit}} free images left", {
                  remaining: access.trial.remaining,
                  limit: access.trial.limit,
                })}
              </p>
            )}

            {/* Which account may pay. The selector only exists when the user
                has an own Higgsfield account to choose. */}
            {byoConnected && (
              <div className="space-y-2">
                <Label>{t("imageGen.sourceLabel", "Image source")}</Label>
                <Select value={source} onValueChange={(value) => handleSourceChange(value as "automatic" | AiImageSourceChoice)}>
                  <SelectTrigger>
                    <SelectValue placeholder={t("imageGen.sourceAutomatic", "Automatic — Higgsfield models use your account")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="automatic">
                      {t("imageGen.sourceAutomatic", "Automatic — Higgsfield models use your account")}
                    </SelectItem>
                    <SelectItem value="platform">{t("imageGen.sourcePlatform", "Postora plan")}</SelectItem>
                    <SelectItem value="byo">{t("imageGen.sourceByo", "My own Higgsfield account")}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t("imageGen.sourceHint", "Automatic sends no source: the server uses your own account when a Higgsfield model runs.")}
                </p>
              </div>
            )}

            {/* The own account runs one model of the user's own list. */}
            {usesOwnAccount && (
              <div className="space-y-2">
                <Label>{t("imageGen.byoModelLabel", "Your Higgsfield model")}</Label>
                <Select value={byoModel} onValueChange={handleByoModelChange} disabled={ownModelsLoading}>
                  <SelectTrigger>
                    <SelectValue placeholder={t("imageGen.byoModelPlaceholder", "Pick a model")} />
                  </SelectTrigger>
                  <SelectContent>
                    {ownModels.map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {ownModelsFailed && (
                  <p className="text-xs text-destructive">
                    {t("imageGen.byoModelsFailed", "We could not read your Higgsfield models.")}
                  </p>
                )}
              </div>
            )}

            {/* Prompt */}
            <div className="space-y-2">
              <Label>{t("imageGen.describeImage", "Describe your image")}</Label>
              <Textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={t("imageGen.promptPlaceholder", "A professional product photo of a modern smartphone on a marble surface with soft lighting...")}
                className="min-h-[100px]"
                disabled={isPlanLocked}
              />
            </div>

            {/* Which models will run — administrator-controlled, read-only here. */}
            <div className="space-y-2">
              <Label>{t("imageGen.aiModel", "AI Model")}</Label>
              <ResolvedModelCards tiers={tiers} />
            </div>

            {/* Reference Images - Only show for Nano Banana models */}
            {supportsReference && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>
                    {t("imageGen.referenceImages", "Reference Images (optional, up to {{count}})", {
                      count: MAX_REFERENCE_IMAGES,
                    })}
                  </Label>
                  <ReferencePresets
                    currentImages={referenceImages}
                    onLoadPreset={setReferenceImages}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleReferenceUpload}
                    className="hidden"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    className="gap-2"
                    disabled={referenceImages.length >= MAX_REFERENCE_IMAGES}
                  >
                    <Upload className="w-4 h-4" />
                    {t("imageGen.uploadRef", "Upload")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsLibraryOpen(true)}
                    className="gap-2"
                    disabled={referenceImages.length >= MAX_REFERENCE_IMAGES}
                  >
                    <FolderOpen className="w-4 h-4" />
                    {t("imageGen.libraryRef", "Library")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsStockPickerOpen(true)}
                    className="gap-2"
                    disabled={referenceImages.length >= MAX_REFERENCE_IMAGES}
                  >
                    <ImageIcon className="w-4 h-4" />
                    {t("imageGen.stockRef", "Stock")}
                  </Button>
                  
                  {/* Reference image previews with drag-and-drop */}
                  {referenceImages.length > 0 && (
                    <DndContext
                      sensors={sensors}
                      collisionDetection={closestCenter}
                      onDragEnd={handleDragEnd}
                    >
                      <SortableContext
                        items={referenceImages.map(img => img.id)}
                        strategy={horizontalListSortingStrategy}
                      >
                        <div className="flex flex-wrap gap-2">
                          {referenceImages.map((img, index) => (
                            <DraggableReferenceImage
                              key={img.id}
                              image={img}
                              index={index}
                              onRemove={removeReferenceImage}
                              onTypeChange={handleReferenceTypeChange}
                            />
                          ))}
                        </div>
                      </SortableContext>
                    </DndContext>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("imageGen.reorderHint", "Drag to reorder (first = most influence). Select type for each reference ({{current}}/{{max}})", {
                    current: referenceImages.length,
                    max: MAX_REFERENCE_IMAGES,
                  })}
                </p>
              </div>
            )}

            {/* Platform Selection */}
            <div className="space-y-2">
              <Label>{t("imageGen.targetPlatform", "Target Platform")}</Label>
              <Select value={selectedPlatform} onValueChange={handlePlatformChange}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-background border border-border z-50">
                  {platformOptions.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.value === "all" ? t("imageGen.platformAll", p.label) : p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t("imageGen.platformHint", "Select a platform to show only supported aspect ratios")}
              </p>
            </div>

            {/* Options Row */}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>{t("imageGen.aspectRatio", "Aspect Ratio")}</Label>
                <Select value={aspectRatio} onValueChange={setAspectRatio}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-background border border-border z-50">
                    {filteredAspectRatios.map((ratio) => (
                      <SelectItem key={ratio.value} value={ratio.value}>
                        {ratio.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedPlatform !== "all" && (
                  <p className="text-xs text-muted-foreground">
                    {t("imageGen.showingRatios", "Showing {{count}} ratio(s) for {{platform}}", {
                      count: filteredAspectRatios.length,
                      platform: platformOptions.find(p => p.value === selectedPlatform)?.label || selectedPlatform,
                    })}
                  </p>
                )}
              </div>

            </div>

            <GradientDivider />

            {/* The saved source could not be read, so nothing is sent until it is. */}
            {sourceLoadError && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                <p className="text-xs text-destructive">
                  {t("imageGen.sourceLoadError", "We could not read your image source settings.")}
                </p>
                <Button type="button" variant="outline" size="sm" onClick={() => void reloadSource()}>
                  {t("imageGen.retry", "Retry")}
                </Button>
              </div>
            )}

            {/* Generate Button */}
            <Button
              onClick={handleGenerate}
              disabled={
                isGenerating ||
                !prompt.trim() ||
                isPlanLocked ||
                isPlanWindowBlocked ||
                sourceLoadError ||
                sourceLoading ||
                (usesOwnAccount && !byoModel)
              }
              className="w-full text-white shadow-lg hover:opacity-95 transition-all border-0 bg-neutral-900 dark:bg-neutral-800"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-4 h-4 me-2 animate-spin" />
                  {tiers.some((t) => SLOW_MODELS.has(t.model_id))
                    ? t("imageGen.generatingSlow", "Generating… up to 2 minutes")
                    : t("imageGen.generating", "Generating...")}
                </>
              ) : isPlanLocked ? (
                t("imageGen.trialExhaustedBtn", "Free images used up")
              ) : isPlanWindowBlocked ? (
                t("imageGen.rateLimitReached", "Rate limit reached")
              ) : (
                <>
                  <Sparkles className="w-4 h-4 me-2" />
                  {t("imageGen.generateBtn", "Generate Image")}
                </>
              )}
            </Button>

            {/* Generated Image Preview */}
            {generatedImage && (
              <Reveal>
                <GradientRingCard variant="emerald" hoverLift={false} ringIntensity="subtle" innerClassName="p-3 space-y-4">
                  <div className="rounded-xl overflow-hidden border border-emerald-400/30 shadow-lg">
                    <img
                      src={generatedImage}
                      alt={t("imageGen.generatedAlt", "Generated")}
                      className="w-full h-auto"
                    />
                  </div>
                  <div className="flex gap-3">
                    <Button onClick={handleUseImage} className="flex-1 text-primary-foreground bg-primary">
                      <ImagePlus className="w-4 h-4 me-2" />
                      {t("imageGen.useImage", "Use Image")}
                    </Button>
                    <Button variant="outline" onClick={handleDownload} className="bg-card border-border/50 hover:border-emerald-400/60">
                      <Download className="w-4 h-4 me-2" />
                      {t("imageGen.download", "Download")}
                    </Button>
                  </div>
                </GradientRingCard>
              </Reveal>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Media Library Picker for reference images */}
      <MediaLibraryPicker
        open={isLibraryOpen}
        onOpenChange={setIsLibraryOpen}
        onSelect={handleLibrarySelect}
        maxFiles={MAX_REFERENCE_IMAGES}
        currentFileCount={referenceImages.length}
        imagesOnly={true}
        showExtendedFilters={true}
      />

      {/* Stock Media Picker for reference images - Photos only from Pexels/Pixabay */}
      <StockMediaPicker
        open={isStockPickerOpen}
        onOpenChange={setIsStockPickerOpen}
        onSelect={handleStockMediaSelect}
        photosOnly={true}
      />
    </>
  );
}
