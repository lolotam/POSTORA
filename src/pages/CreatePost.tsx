import { useMemo, useState, useCallback, useEffect, useRef, useLayoutEffect } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { Label } from "@/components/ui/label";
import { Platform } from "@/lib/types";
import { useToast } from "@/hooks/use-toast";
import { usePostForm } from "@/hooks/usePostForm";
import { usePlatformSettings } from "@/hooks/usePlatformSettings";
import { useMusicCopyright } from "@/hooks/useMusicCopyright";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useUserRole } from "@/hooks/useUserRole";
import { useYouTubeThumbnails } from "@/hooks/useYouTubeThumbnails";
import { useMediaEditors } from "@/hooks/useMediaEditors";
import { usePublishing } from "@/contexts/PublishingContext";
import { useUnsplashAttribution } from "@/hooks/useUnsplashAttribution";
import type { Json } from "@/integrations/supabase/types";
import { supabase } from "@/integrations/supabase/client";
import { MEDIA_REQUIRED_PLATFORMS, TIKTOK_PHOTO_WARNING, platformCharLimits } from "@/lib/platformConstants";
import { enqueuePostPublish } from "@/features/publishing/infrastructure/enqueuePostPublish";
import { logRecoveredSubmissionRefused } from "@/features/publishing/infrastructure/recoveryRefusalLog";
import { repairRecoveredPost } from "@/features/publishing/infrastructure/repairRecoveredPost";
import {
  canonicalIntentJson,
  fingerprintYoutubeSettings,
  normalizeStoredFingerprintCaptionSummary,
} from "@/features/publishing/domain/submissionFingerprint";
import * as mediaIntake from "@/features/publishing/domain/mediaIntake";
import { hasSelectedConnectedAccount } from "@/features/publishing/domain/accountSelection";
import {
  allowsReelCover,
  isStoryOnlyInstagramPost,
  publishesAsInstagramReel,
  type CoverUploadCoordinator,
} from "@/features/instagram-reel-cover";
import { TikTokSettingsState } from "@/components/post/settings/TikTokSettings";
import { YouTubeSettingsState } from "@/components/post/settings/YouTubeSettings";
import { missingYoutubeDeclarations, youtubeDeclarationProofOf } from "@/lib/youtubePublishSafety";
import { useSavedFieldSuggestions } from "@/hooks/useSavedFieldSuggestions";
import {
  parsePostQuotaError,
  quotaDayLooksFull,
  usePostQuotaMessages,
} from "@/features/post-quota";
import { useQuotas } from "@/hooks/useQuotas";
import { useTranslation } from "react-i18next";

// Extracted components
import { CreatePostHeader } from "@/components/post/CreatePostHeader";
import { ComposerComplianceBar } from "@/components/post/ComposerComplianceBar";
import { ComposerCaptionWorkbench } from "@/components/post/ComposerCaptionWorkbench";
import { ComposerFormatBar, type ComposerFormat } from "@/components/post/ComposerFormatBar";
import { ComposerMediaActions } from "@/components/post/ComposerMediaActions";
import { ComposerPreviewCard } from "@/components/post/ComposerPreviewCard";
import { ComposerReadinessDock } from "@/components/post/ComposerReadinessDock";
import {
  computeComposerReadiness,
  readPlatformCaptions,
  resolvePlatformCopyOverrides,
} from "@/features/publishing/domain/composerReadiness";
import { Button } from "@/components/ui/button";
import { ArrowRight } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import { UploadMethodSelector } from "@/components/post/UploadMethodSelector";
import { MediaUploadArea } from "@/components/post/MediaUploadArea";
import { CaptionSection } from "@/components/post/CaptionSection";
import { SchedulingSection } from "@/components/post/SchedulingSection";
import { AccountSelectionSidebar } from "@/components/post/AccountSelectionSidebar";
import { PostActions } from "@/components/post/PostActions";
import { PostSavedActions } from "@/components/post/PostSavedActions";
import type { PlatformSettingsSectionProps } from "@/components/post/PlatformSettingsSection";
import { MediaEditorDialogs } from "@/components/post/MediaEditorDialogs";
import { MediaSummaryBanner } from "@/components/post/MediaSummaryBanner";
import { ProcessingStatusPanel } from "@/components/post/ProcessingStatusPanel";
import { TikTokForYouPreview } from "@/components/post/TikTokForYouPreview";
import { Icon3D, GradientDivider } from "@/components/fx";
import { ImagePlus, Type } from "lucide-react";

interface SavedPostCompletion {
  postId: string;
  status: "scheduled" | "submitted" | "unconfirmed";
}

interface CreatePostComposerProps {
  onSaved: (completion: SavedPostCompletion) => void;
  onStartNewPost: () => void;
}

/** Submit ids this tab has already seen accepted; no second enqueue per intent. */
const acceptedSubmitIds = new Set<string>();

/** Metadata keys that carry copy only; same-row repair may change these alone. */
const REPAIR_COPY_METADATA_KEYS = [
  "platform_captions",
  "tiktok_title",
  "twitter_custom_title",
  "facebook_reel_description",
  "linkedin_description",
  "youtube_description",
] as const;

type RepairTargetState = { postId: string; fingerprint: string };

// Compare the canonical submission excluding only the text the creator chose to edit.
function nonCopyIntentIdentity(fingerprint: string): string | null {
  try {
    const intent = JSON.parse(fingerprint);
    if (!intent?.youtube || typeof intent.youtube !== "object" || Array.isArray(intent.youtube)) return null;
    delete intent.caption;
    for (const key of REPAIR_COPY_METADATA_KEYS) delete intent.youtube[key];
    return canonicalIntentJson(intent);
  } catch {
    return null;
  }
}

export default function CreatePost() {
  const location = useLocation();
  const editIdentity = new URLSearchParams(location.search).get("edit") || "";
  return <CreatePostSession key={editIdentity} />;
}

function CreatePostSession() {
  const [completion, setCompletion] = useState<(SavedPostCompletion & { locationKey: string }) | null>(null);
  const [composerGeneration, setComposerGeneration] = useState(0);
  const composerGenerationRef = useRef(0);
  const navigate = useNavigate();
  const location = useLocation();
  const locationKeyRef = useRef(location.key);
  useLayoutEffect(() => {
    locationKeyRef.current = location.key;
  }, [location.key]);

  const startNewPost = useCallback(() => {
    sessionStorage.removeItem("postora_post_draft");
    sessionStorage.removeItem("postora_reuse_payload");
    sessionStorage.removeItem("mediaLibrarySelection");
    // A NEW upload gets a fresh submit identity. Only the browser keys are
    // cleared; the already-persisted post row is never deleted or overwritten.
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith("youtube-stage3-submit:") || key.startsWith("youtube-stage3-intent:")) {
        sessionStorage.removeItem(key);
      }
    }
    const params = new URLSearchParams(location.search);
    params.delete("edit");
    params.delete("from");
    navigate({ pathname: location.pathname, search: params.toString() }, { replace: true, state: null });
    setCompletion(null);
    composerGenerationRef.current += 1;
    setComposerGeneration(composerGenerationRef.current);
  }, [location.pathname, location.search, navigate]);

  if (completion && completion.locationKey === location.key) {
    return (
      <>
        <div className="space-y-6 pb-8">
          <PostSavedActions postId={completion.postId} status={completion.status} onCreateNewPost={startNewPost} />
        </div>
      </>
    );
  }

  return <CreatePostComposer key={composerGeneration} onSaved={(saved) => {
    if (composerGeneration !== composerGenerationRef.current) return;
    setCompletion({ ...saved, locationKey: locationKeyRef.current });
  }} onStartNewPost={startNewPost} />;
}

function CreatePostComposer({ onSaved, onStartNewPost }: CreatePostComposerProps) {
  const { t } = useTranslation("post");
  const { toast, toasts } = useToast();
  const location = useLocation();
  // The composer moves ITSELF onto the persisted row when the server refuses
  // a publish: the owner stays on the post they wrote instead of being sent
  // to History for a post that will never publish.
  const navigate = useNavigate();
  const { flags, isLoading: isFlagsLoading } = useFeatureFlags();
  const { isAdmin } = useUserRole();
  // The quota of a post is NOT decided here: the server decides, and the hint
  // is shown next to the date picker.
  const { formatMessage: formatQuotaMessage, formatHint: formatQuotaHint } = usePostQuotaMessages();

  // Compute hidden platforms based on feature flags (admin sees all)
  const hiddenPlatforms = useMemo(() => {
    if (isAdmin) return [] as Platform[];
    const PLATFORM_FLAG_MAP: Record<Platform, string> = {
      facebook: "tabFacebook",
      instagram: "tabInstagram",
      threads: "tabThreads",
      tiktok: "tabTiktok",
      youtube: "tabYoutube",
      linkedin: "tabLinkedin",
      twitter: "tabTwitter",
      pinterest: "tabPinterest",
      bluesky: "tabBluesky",
      reddit: "tabReddit",
      whatsapp: "tabWhatsapp",
    };
    return (Object.entries(PLATFORM_FLAG_MAP) as [Platform, string][])
      .filter(([, flagKey]) => (flags as any)[flagKey] === false)
      .map(([platform]) => platform);
  }, [flags, isAdmin]);

  // Core form state hook
  const navigationType = useNavigationType();
  const quotaRedirect = location.state?.quotaRedirect;
  const notice = toasts?.[0];
  const postForm = usePostForm(
    navigationType === "REPLACE" && notice?.open === true && quotaRedirect?.toastId === notice.id
      ? quotaRedirect.postId
      : undefined,
  );
  const {
    caption, setCaption,
    selectedPlatforms, setSelectedPlatforms,
    selectedAccountIds, setSelectedAccountIds,
    files, setFiles,
    isPosting, setIsPosting,
    isUploading,
    isDragging,
    scheduledAt, setScheduledAt,
    scheduleEnabled, setScheduleEnabled,
    scheduleTimezone, setScheduleTimezone,
    uploadMethod, setUploadMethod,
    platformFilter, setPlatformFilter,
    fileInputRef,
    availableAccounts,
    accountsByPlatform,
    allPlatforms,
    filteredAccountsForUploadMethod,
    hasOnlyImages,
    hasVideo,
    accountsLoading,
    connectedAccounts,
    user,
    profile,
    mediaAnalysis,
    platformEligibility,
    eligiblePlatforms,
    handleFileSelect,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    removeFile,
    updatePlatformSelection,
    handlePlatformFilterToggle,
    captureDraftCleanup,
    validatePost,
    uploadFileToStorage,
    showSuccessToast,
    showErrorToast,
    uploadUrlToStorage,
    editPostId,
    editMetadata,
    isLoadingEditPost,
    editLoadError,
    retryEditPost,
  } = postForm;

  // The capacity of the day the post would publish on, as a HINT.
  //
  // The moment the post publishes at is the day its quota is counted
  // against, so it is the day the hint is about. A post that is not
  // scheduled publishes now, and "now" is the day the hint asks about.
  //
  // The hint NEVER refuses and never disables the submit: the limits and the
  // counting live in the database, and the database refuses the write that
  // crosses a limit.
  const quotaPublishAt = scheduleEnabled && scheduledAt ? scheduledAt.toISOString() : null;
  const { postQuota } = useQuotas(quotaPublishAt, editPostId);

  // The media the worker will publish, in order: the local files first, then the
  // URL media. The first item decides whether the post is a Reel.
  const [urlMediaType, setUrlMediaType] = useState<"images" | "video">("images");
  const [imageUrls, setImageUrls] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const effectiveMediaKinds = useMemo<string[]>(() => mediaIntake.effectiveMediaKinds({
    fileTypes: files.map((file) => file.fileType),
    uploadMethod,
    urlMedia: { urlMediaType, imageUrls, videoUrl },
  }), [files, uploadMethod, urlMediaType, videoUrl, imageUrls]);

  // The worker publishes a Reel only when the first media file is a video, and a
  // cover is the picture of a single video.
  const publishesAsReel = publishesAsInstagramReel(effectiveMediaKinds);
  const canHaveCover = allowsReelCover(effectiveMediaKinds);
  const singleVideoIdentity = useMemo<string | null>(() => {
    if (!canHaveCover) return null;
    if (files.length === 1 && files[0].fileType === "video") {
      return `file:${files[0].id}`;
    }
    if (files.length === 0 && uploadMethod === "url" && urlMediaType === "video" && videoUrl.trim()) {
      return `url:${videoUrl.trim()}`;
    }
    return null;
  }, [canHaveCover, files, uploadMethod, urlMediaType, videoUrl]);

  // Platform settings hook
  // The worker decides by the first media file whether the post is an Instagram
  // Reel, so the settings ask the same question about the same media.
  const platformSettings = usePlatformSettings(
    user?.id,
    selectedAccountIds,
    selectedPlatforms,
    canHaveCover,
  );
  // A stable setter, so the effects that restore the cover do not re-run.
  const setInstagramCoverUrl = platformSettings.setInstagramCoverUrl;

  // Music copyright hook
  const { checkMusicCopyright, isChecking: isCheckingMusic, result: musicCopyrightResult } = useMusicCopyright();

  // YouTube thumbnail hook
  const youtubeThumbnails = useYouTubeThumbnails({
    files,
    setYoutubeAutoThumbnails: platformSettings.setYoutubeAutoThumbnails,
    setYoutubeSelectedAutoThumbnail: platformSettings.setYoutubeSelectedAutoThumbnail,
    setYoutubeAiGeneratedThumbnails: platformSettings.setYoutubeAiGeneratedThumbnails,
    setYoutubeGeneratingAiThumbnail: platformSettings.setYoutubeGeneratingAiThumbnail,
  });

  // Media editors hook (cropper + compressor)
  const mediaEditors = useMediaEditors({
    files,
    setFiles,
    uploadFileToStorage,
    user,
    flags,
    isFlagsLoading,
  });

  // Realtime updates for publishing progress (from context)
  const { trackPublishingPost, clearPublishingPost } = usePublishing();

  // The copy every platform publishes instead of the master copy.
  //
  // The copy written for the platform wins, then the legacy metadata field the
  // platform owns. The rule is pure and lives in the domain module, so the
  // composer and the worker can never disagree about what a platform publishes.
  const copyOverrides = useMemo(
    () => resolvePlatformCopyOverrides(
      platformSettings.platformCaptions,
      {
        tiktok: platformSettings.tiktokTitle,
        youtube: platformSettings.youtubeDescription,
        twitter: platformSettings.twitterCustomTitle,
        linkedin: platformSettings.linkedinDescription,
        facebook: platformSettings.facebookReelDescription,
      },
      platformSettings.facebookPostTypes,
    ),
    [
      platformSettings.platformCaptions,
      platformSettings.tiktokTitle,
      platformSettings.youtubeDescription,
      platformSettings.twitterCustomTitle,
      platformSettings.linkedinDescription,
      platformSettings.facebookReelDescription,
      platformSettings.facebookPostTypes,
    ],
  );

  // The two Facebook surfaces the post publishes, resolved separately: the
  // feed publishes the Facebook copy or the master copy, and a Reel publishes
  // its dedicated description first. The attribution rules check them as the
  // two distinct captions they are.
  const facebookSurfaces = useMemo(
    () => ({
      feedSelected: platformSettings.facebookPostTypes.includes("feed"),
      reelSelected: platformSettings.facebookPostTypes.includes("reel"),
      feedOwnText: platformSettings.platformCaptions.facebook ?? "",
      reelDescription: platformSettings.facebookReelDescription,
    }),
    [
      platformSettings.facebookPostTypes,
      platformSettings.platformCaptions,
      platformSettings.facebookReelDescription,
    ],
  );

  // A deliberate submission owns one stable id. A lost acknowledgement or a
  // reload reuses it, so the posts primary key rejects the second insert
  // instead of putting a second video on the channel.
  const submitStorageKey = `youtube-stage3-submit:${user?.id ?? "anonymous"}:${editPostId ?? "new"}`;
  // The immutable source intent is persisted with the submit id so a reload
  // can restore the EXACT YouTube settings and external source inputs before
  // it compares intent with the stored row. Without this, a customized draft
  // reloads blank and its changed fingerprint is rejected as a new intent.
  const intentSnapshotKey = `youtube-stage3-intent:${user?.id ?? "anonymous"}:${editPostId ?? "new"}`;
  // A pending submission survives a reload as this key PAIR: the stable id
  // and the persisted intent. Their presence marks a possible retry of the
  // same submission — neither key alone qualifies, and neither proves
  // acceptance; only the owner-scoped server row can do that. While the pair
  // exists, the restored copy is the accepted intent and must reach the
  // comparison untouched, so the automatic crediting stands down.
  const [pendingRecovery] = useState(() => {
    if (editPostId) return false;
    try {
      return sessionStorage.getItem(submitStorageKey) !== null
        && sessionStorage.getItem(intentSnapshotKey) !== null;
    } catch {
      return false;
    }
  });
  // The offer appears only after a recovered pending unstamped row was refused
  // for its credit. It binds the server-verified row id and its stored intent
  // fingerprint captured at that refusal; session keys alone never authorize
  // a repair. Until the owner picks the explicit repair, both retry keys and
  // the saved intent stay untouched.
  const [repairOffer, setRepairOffer] = useState<RepairTargetState | null>(null);
  // Explicit same-row repair carries the verified identity captured at the
  // refusal; every save revalidates the row and the unchanged non-copy intent.
  const [repairMode, setRepairMode] = useState<RepairTargetState | null>(null);

  // Unsplash attribution management
  //
  // The overrides are resolved first, so the credit status is derived from
  // the caption each selected platform actually publishes.
  const {
    requiredAttribution: unsplashAttribution,
    isAttributionValid,
    validationError: unsplashValidationError,
    hasUnsplashImages,
    captionCreditStatus,
    isMasterCaptionValid,
  } = useUnsplashAttribution({
    files,
    caption,
    setCaption,
    // A pending recovery restores text an older client accepted. Appending
    // a credit the original submission never carried would change the intent
    // and turn the retry into a refusal, so the writes stay off until the
    // receipt is resolved. Fresh drafts and edits are unaffected.
    autoAppend: !pendingRecovery && !repairMode,
    selectedPlatforms,
    copyOverrides,
    setPlatformCaption: platformSettings.setPlatformCaption,
    facebookSurfaces,
  });

  const composerReadiness = useMemo(() => computeComposerReadiness({
    selectedPlatforms,
    selectedAccountIds,
    accounts: connectedAccounts.map((account) => ({
      id: account.id,
      platform: account.platform,
      auth_provider: (account as { auth_provider?: string }).auth_provider ?? null,
    })),
    uploadMethod,
    fileCount: files.length,
    hasOnlyImages,
    masterCaption: caption,
    captionLength: caption.length,
    characterLimit: selectedPlatforms.length > 0
      ? Math.min(...selectedPlatforms.map((platform) => platformCharLimits[platform]))
      : null,
    hasUnsplashImages,
    isAttributionValid,
    tiktok: {
      privacyLevel: platformSettings.tiktokPrivacyLevel,
      consentAgreed: platformSettings.tiktokConsentAgreed,
    },
    youtube: {
      madeForKids: platformSettings.youtubeMadeForKids,
      containsSyntheticMedia: platformSettings.youtubeContainsSyntheticMedia,
    },
    pinterest: { boardId: platformSettings.selectedPinterestBoard },
    reddit: {
      subreddit: platformSettings.redditSubreddit,
      title: platformSettings.redditTitle,
    },
    scheduleEnabled,
    scheduledAt,
    twitter: {
      threadMode: platformSettings.twitterThreadMode,
      postAsLongTweet: platformSettings.twitterPostAsLongTweet,
    },
    copyOverrides,
  }), [
    selectedPlatforms,
    selectedAccountIds,
    connectedAccounts,
    uploadMethod,
    files.length,
    hasOnlyImages,
    caption,
    hasUnsplashImages,
    isAttributionValid,
    platformSettings.tiktokPrivacyLevel,
    platformSettings.tiktokConsentAgreed,
    platformSettings.youtubeMadeForKids,
    platformSettings.youtubeContainsSyntheticMedia,
    platformSettings.selectedPinterestBoard,
    platformSettings.redditSubreddit,
    platformSettings.redditTitle,
    scheduleEnabled,
    scheduledAt,
    platformSettings.twitterThreadMode,
    platformSettings.twitterPostAsLongTweet,
    copyOverrides,
  ]);

  // The platforms the composer offers as targets, hidden ones excluded.
  const composerTargetPlatforms = useMemo(
    () => allPlatforms.filter((platform) => !hiddenPlatforms.includes(platform)),
    [allPlatforms, hiddenPlatforms],
  );

  const previewMediaFiles = useMemo(
    () => files.map((file) => ({
      previewUrl: file.previewUrl,
      fileType: file.fileType,
      mediaSource: file.mediaSource,
      photographerName: file.photographerName,
      photographerUrl: file.photographerUrl,
      unsplashUrl: file.unsplashUrl,
    })),
    [files],
  );

  const missingByPlatform = useMemo(() => {
    const map: Partial<Record<Platform, number>> = {};
    for (const entry of composerReadiness.platforms) {
      map[entry.platform] = entry.missing.length;
    }
    return map;
  }, [composerReadiness]);

  const [carouselFormatSelected, setCarouselFormatSelected] = useState(false);

  // The quick format bar shows the format the post types describe today.
  const activeFormat: ComposerFormat = useMemo(() => {
    const trackIg = selectedPlatforms.length === 0 || selectedPlatforms.includes("instagram");
    const trackFb = selectedPlatforms.length === 0 || selectedPlatforms.includes("facebook");
    const trackYt = selectedPlatforms.length === 0 || selectedPlatforms.includes("youtube");

    if (
      (trackIg && platformSettings.instagramPostTypes.includes("reel")) ||
      (trackFb && platformSettings.facebookPostTypes.includes("reel")) ||
      (trackYt && platformSettings.youtubeVideoType === "short")
    ) {
      return "reel";
    }
    if (
      (trackIg && platformSettings.instagramPostTypes.includes("story")) ||
      (trackFb && platformSettings.facebookPostTypes.includes("story"))
    ) {
      return "story";
    }
    return carouselFormatSelected ? "carousel" : "post";
  }, [
    selectedPlatforms,
    platformSettings.instagramPostTypes,
    platformSettings.facebookPostTypes,
    platformSettings.youtubeVideoType,
    carouselFormatSelected,
  ]);


  // Pre-fill caption from Brand Intelligence "Use in Post"
  useEffect(() => {
    if (location.state?.caption && !caption) {
      setCaption(location.state.caption);
    }
  }, [location.state]);

  // UI state
  const submittingRef = useRef(false);
  // A cover that is still uploading is not part of the post yet: the
  // submission waits for it rather than publishing without it. The composer
  // owns the upload, so a cover that finishes after the field was replaced can
  // no longer overwrite a newer one.
  const [coverUploading, setCoverUploading] = useState(false);
  const coverOperationRef = useRef(0);
  const coverUploadCoordinator = useMemo<CoverUploadCoordinator>(() => ({
    start: () => {
      coverOperationRef.current += 1;
      setCoverUploading(true);
      return coverOperationRef.current;
    },
    end: (operation: number) => {
      // A newer upload owns the cover now: this one may not commit it, and the
      // pending flag is not its to clear.
      if (operation !== coverOperationRef.current) return false;
      setCoverUploading(false);
      return true;
    },
    invalidate: () => {
      coverOperationRef.current += 1;
      setCoverUploading(false);
    },
  }), []);

  // A stored metadata field that carries text.
  const storedText = (value: unknown): string =>
    typeof value === "string" ? value : "";
  const [restoredIntent] = useState<{
    youtubeSettings?: Partial<YouTubeSettingsState> & Record<string, unknown>;
    scheduleRequested?: boolean;
    intake?: {
      uploadMethod?: "local" | "url" | "text";
      urlMediaType?: "images" | "video";
      imageUrls?: string;
      videoUrl?: string;
    };
  } | null>(() => {
    try {
      const raw = sessionStorage.getItem(intentSnapshotKey);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  const getOrCreateSubmitId = () => {
    let id = sessionStorage.getItem(submitStorageKey);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(submitStorageKey, id);
    }
    return id;
  };
  const clearSubmitId = (submitId: string) => {
    if (sessionStorage.getItem(submitStorageKey) !== submitId) return;
    sessionStorage.removeItem(submitStorageKey);
    sessionStorage.removeItem(intentSnapshotKey);
  };
  const [previewOpen, setPreviewOpen] = useState(false);
  const [schedulingOpen, setSchedulingOpen] = useState(true);
  // The copy being edited: the master copy, or the copy of one platform.
  const [activeCopyPlatform, setActiveCopyPlatform] = useState<Platform | null>(null);
  // The workbench that holds the copy and the settings of a platform. It is
  // scrolled into view when a platform is opened from a target pill or from
  // the compliance strip.
  const workbenchRef = useRef<HTMLDivElement>(null);
  // The platform the live preview shows.
  const [previewPlatform, setPreviewPlatform] = useState<Platform | null>(null);

  // Build map of ALL selected accounts per platform (for preview identity switching)
  const previewIdentitiesByPlatform = useMemo(() => {
    const map: Partial<Record<Platform, { id: string; username?: string | null; avatarUrl?: string | null }[]>> = {};
    for (const id of selectedAccountIds) {
      const acc = connectedAccounts.find((a) => a.id === id);
      if (!acc) continue;
      if (!map[acc.platform]) map[acc.platform] = [];
      map[acc.platform]!.push({ id: acc.id, username: acc.platform_username, avatarUrl: acc.avatar_url });
    }
    return map;
  }, [connectedAccounts, selectedAccountIds]);

  const { youtubeCaption, setYoutubeCaption } = platformSettings;
  const previousSelectedYoutubeChannelKeyRef = useRef<string | null>(null);
  const hasSelectedYoutubeChannelRef = useRef(false);
  useEffect(() => {
    if (accountsLoading) return;
    const selectedYoutubeAccounts = connectedAccounts.filter(
      (account) => account.platform === "youtube" && selectedAccountIds.includes(account.id),
    );
    const hasComposioYoutube = selectedYoutubeAccounts.some(
      (account) => (account as { auth_provider?: string }).auth_provider === "composio",
    );
    const nativeYoutubeAccounts = selectedYoutubeAccounts.filter(
      (account) => (account as { auth_provider?: string }).auth_provider !== "composio",
    );
    const distinctNativeChannels = new Set(
      nativeYoutubeAccounts.map((account) => {
        const channelId = account.platform_user_id?.trim();
        return channelId && channelId.length > 0 ? `channel:${channelId}` : `account:${account.id}`;
      }),
    );
    const singleChannelKey =
      !hasComposioYoutube && distinctNativeChannels.size === 1 ? [...distinctNativeChannels][0] : null;
    if (singleChannelKey !== null) {
      hasSelectedYoutubeChannelRef.current = true;
    }
    const channelChanged =
      previousSelectedYoutubeChannelKeyRef.current !== null &&
      singleChannelKey !== null &&
      previousSelectedYoutubeChannelKeyRef.current !== singleChannelKey;
    if (singleChannelKey !== null || !youtubeCaption) {
      previousSelectedYoutubeChannelKeyRef.current = singleChannelKey;
    }
    const ineligibleTarget =
      hasComposioYoutube ||
      distinctNativeChannels.size > 1 ||
      (distinctNativeChannels.size === 0 && hasSelectedYoutubeChannelRef.current) ||
      channelChanged;
    if (
      ineligibleTarget &&
      youtubeCaption &&
      !youtubeCaption.alreadySubmitted
    ) {
      setYoutubeCaption(null);
    }
  }, [
    accountsLoading,
    connectedAccounts,
    selectedAccountIds,
    setYoutubeCaption,
    youtubeCaption,
  ]);

  const currentYoutubeVideoSourceKey = useMemo(() => {
    if (uploadMethod === "url") {
      return urlMediaType === "video" && videoUrl.trim().length > 0 ? videoUrl.trim() : null;
    }
    const videoFile = files.find((f) => f.fileType === "video");
    return videoFile?.previewUrl ?? videoFile?.cloudinaryUrl ?? videoFile?.storagePath ?? null;
  }, [files, uploadMethod, urlMediaType, videoUrl]);

  const previousVideoSourceForCaptionRef = useRef<string | null>(null);
  useEffect(() => {
    const prevSource = previousVideoSourceForCaptionRef.current;
    previousVideoSourceForCaptionRef.current = currentYoutubeVideoSourceKey;
    if (!youtubeCaption || youtubeCaption.alreadySubmitted) return;
    const sourceReplaced = prevSource !== null && prevSource !== currentYoutubeVideoSourceKey;
    if (sourceReplaced) {
      setYoutubeCaption(null);
      return;
    }
    if (
      youtubeCaption.source === "audio" &&
      (!currentYoutubeVideoSourceKey ||
        (youtubeCaption.sourceKey && youtubeCaption.sourceKey !== currentYoutubeVideoSourceKey))
    ) {
      setYoutubeCaption(null);
    }
  }, [
    currentYoutubeVideoSourceKey,
    setYoutubeCaption,
    youtubeCaption,
  ]);

  // Handle account toggle
  const handleAccountToggle = async (accountId: string, platform: Platform) => {
    const isAdding = !selectedAccountIds.includes(accountId);

    if (isAdding && platform === "tiktok" && hasOnlyImages) {
      showErrorToast(TIKTOK_PHOTO_WARNING.title, TIKTOK_PHOTO_WARNING.message);
      return;
    }

    setSelectedAccountIds((prev) =>
      prev.includes(accountId) ? prev.filter((id) => id !== accountId) : [...prev, accountId]
    );
    updatePlatformSelection(isAdding, platform, accountId, selectedAccountIds);

    if (platform === "pinterest" && isAdding) {
      platformSettings.fetchPinterestBoards();
    } else if (platform === "pinterest" && !isAdding) {
      const remaining = selectedAccountIds.filter(id =>
        connectedAccounts.find(a => a.id === id && a.platform === "pinterest")
      ).length;
      if (remaining <= 1) {
        platformSettings.setPinterestBoards([]);
        platformSettings.setSelectedPinterestBoard("");
      }
    }

    if (platform === "youtube" && !isAdding) {
      const remainingYoutube = selectedAccountIds.filter(id =>
        id !== accountId && connectedAccounts.find(a => a.id === id && a.platform === "youtube")
      ).length;
      if (remainingYoutube === 0) {
        platformSettings.setYoutubePlaylist("");
        platformSettings.setYoutubeCaption(null);
      }
    }

    if (platform === "tiktok" && isAdding) {
      platformSettings.fetchTiktokCreatorInfo(accountId);
    }
  };

  const {
    setPinterestBoards,
    setSelectedPinterestBoard,
    setYoutubePlaylist,
    setPlatformCaption,
    replacePlatformCaptions,
    setTiktokTitle,
    setTwitterCustomTitle,
    setFacebookReelDescription,
    setLinkedinDescription,
  } = platformSettings;

  // The settings a platform owns are cleared when it leaves the post.
  const clearPlatformSettings = useCallback((platform: Platform) => {
    if (platform === "pinterest") {
      setPinterestBoards([]);
      setSelectedPinterestBoard("");
    }
    if (platform === "youtube") {
      setYoutubePlaylist("");
      setYoutubeCaption(null);
    }
    // The copy of the platform leaves the post with it.
    setPlatformCaption(platform, "");
  }, [
    setPinterestBoards,
    setSelectedPinterestBoard,
    setYoutubePlaylist,
    setYoutubeCaption,
    setPlatformCaption,
  ]);

  const handleUploadMethodChange = useCallback((method: "local" | "url" | "text") => {
    setUploadMethod(method);
    if (method !== "text") return;

    setSelectedAccountIds((prev) =>
      prev.filter((id) => {
        const account = connectedAccounts.find((entry) => entry.id === id);
        return account ? !MEDIA_REQUIRED_PLATFORMS.includes(account.platform) : false;
      }),
    );
    setSelectedPlatforms((prev) => prev.filter((platform) => !MEDIA_REQUIRED_PLATFORMS.includes(platform)));
    for (const platform of MEDIA_REQUIRED_PLATFORMS) {
      clearPlatformSettings(platform);
    }
    setActiveCopyPlatform((prev) => (prev && MEDIA_REQUIRED_PLATFORMS.includes(prev) ? null : prev));
  }, [setUploadMethod, setSelectedAccountIds, connectedAccounts, setSelectedPlatforms, clearPlatformSettings]);

  // The accounts of a platform leave the post together with the platform.
  const removePlatformFromSelection = (platform: Platform, accountIds: string[]) => {
    setSelectedAccountIds((prev) => prev.filter((id) => !accountIds.includes(id)));
    setSelectedPlatforms((prev) => prev.filter((entry) => entry !== platform));
    clearPlatformSettings(platform);
    setActiveCopyPlatform((prev) => (prev === platform ? null : prev));
  };

  // The accounts of a platform join the post together with the platform.
  const addPlatformToSelection = (platform: Platform, accountIds: string[]) => {
    setSelectedAccountIds((prev) => [...new Set([...prev, ...accountIds])]);
    setSelectedPlatforms((prev) => (prev.includes(platform) ? prev : [...prev, platform]));
    if (platform === "pinterest") {
      platformSettings.fetchPinterestBoards();
    }
    if (platform === "tiktok") {
      platformSettings.fetchTiktokCreatorInfo(accountIds[0]);
    }
  };

  // Handle Select All for a platform
  const handleSelectAllPlatform = (platform: Platform) => {
    if (platform === "tiktok" && hasOnlyImages) {
      toast({ title: TIKTOK_PHOTO_WARNING.title, description: TIKTOK_PHOTO_WARNING.message, variant: "destructive" });
      return;
    }

    const platformAccounts = accountsByPlatform[platform] || [];
    const platformAccountIds = platformAccounts.map(acc => acc.id);
    const allSelected = platformAccountIds.every(id => selectedAccountIds.includes(id));

    if (allSelected) {
      removePlatformFromSelection(platform, platformAccountIds);
    } else {
      setSelectedAccountIds(prev => [...new Set([...prev, ...platformAccountIds])]);
      if (!selectedPlatforms.includes(platform)) {
        setSelectedPlatforms(prev => [...prev, platform]);
      }
      if (platform === "pinterest") {
        platformSettings.fetchPinterestBoards();
      }
    }
  };

  // The platform pills of the composer turn a whole platform on or off.
  //
  // A platform is on when at least one of its accounts is selected, so the
  // pill and the account chips can never disagree about the target.
  const handleTogglePlatform = (platform: Platform) => {
    if (platform === "tiktok" && hasOnlyImages) {
      toast({
        title: TIKTOK_PHOTO_WARNING.title,
        description: TIKTOK_PHOTO_WARNING.message,
        variant: "destructive",
      });
      return;
    }

    const platformAccountIds = (accountsByPlatform[platform] || []).map((account) => account.id);
    const isOn = platformAccountIds.some((id) => selectedAccountIds.includes(id));

    if (isOn) {
      removePlatformFromSelection(platform, platformAccountIds);
      return;
    }

    if (platformAccountIds.length === 0) return;

    addPlatformToSelection(platform, platformAccountIds);
  };

  // Opens the copy and the settings of a platform in the workbench, so the
  // creator answers a compliance question where the copy is written.
  const openPlatformSettings = (platform: Platform) => {
    setActiveCopyPlatform(platform);
    setPreviewPlatform(platform);
    workbenchRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  // The copy of a platform is written into the slot the post metadata carries
  // for it, so an override reaches the worker with no new contract.
  const handleCopyOverrideChange = (platform: Platform, value: string) => {
    platformSettings.setPlatformCaption(platform, value);
  };

  // The quick format bar writes the post types of the platforms that have
  // them, instead of asking the creator to open three settings panels.
  const handleFormatChange = (format: ComposerFormat) => {
    setCarouselFormatSelected(format === "carousel");
    const trackIg = selectedPlatforms.length === 0 || selectedPlatforms.includes("instagram");
    const trackFb = selectedPlatforms.length === 0 || selectedPlatforms.includes("facebook");
    const trackYt = selectedPlatforms.length === 0 || selectedPlatforms.includes("youtube");

    if (format === "reel") {
      if (trackIg) platformSettings.setInstagramPostTypes(["reel"]);
      if (trackFb) platformSettings.setFacebookPostTypes(["reel"]);
      if (trackYt) platformSettings.setYoutubeVideoType("short");
      return;
    }
    if (format === "story") {
      if (trackIg) platformSettings.setInstagramPostTypes(["story"]);
      if (trackFb) platformSettings.setFacebookPostTypes(["story"]);
      if (trackYt && platformSettings.youtubeVideoType === "short") {
        platformSettings.setYoutubeVideoType("video");
      }
      return;
    }
    // A post and a carousel are both a feed post on Instagram and Facebook.
    if (trackIg) platformSettings.setInstagramPostTypes(["feed"]);
    if (trackFb) platformSettings.setFacebookPostTypes(["feed"]);
    if (trackYt) platformSettings.setYoutubeVideoType("video");
  };

  // Build TikTok settings state
  const tiktokSettingsState: TikTokSettingsState = {
    privacyLevel: platformSettings.tiktokPrivacyLevel,
    allowComment: platformSettings.tiktokAllowComment,
    allowDuet: platformSettings.tiktokAllowDuet,
    allowStitch: platformSettings.tiktokAllowStitch,
    title: platformSettings.tiktokTitle,
    discloseContent: platformSettings.tiktokDiscloseContent,
    yourBrand: platformSettings.tiktokYourBrand,
    brandedContent: platformSettings.tiktokBrandedContent,
    aiGenerated: platformSettings.tiktokAiGenerated,
    consentAgreed: platformSettings.tiktokConsentAgreed,
    musicCheck: platformSettings.tiktokMusicCheck,
    contentCheck: platformSettings.tiktokContentCheck,
  };

  const handleTiktokSettingsChange = (changes: Partial<TikTokSettingsState>) => {
    if (changes.privacyLevel !== undefined) platformSettings.setTiktokPrivacyLevel(changes.privacyLevel);
    if (changes.allowComment !== undefined) platformSettings.setTiktokAllowComment(changes.allowComment);
    if (changes.allowDuet !== undefined) platformSettings.setTiktokAllowDuet(changes.allowDuet);
    if (changes.allowStitch !== undefined) platformSettings.setTiktokAllowStitch(changes.allowStitch);
    if (changes.title !== undefined) platformSettings.setPlatformCaption("tiktok", changes.title);
    if (changes.discloseContent !== undefined) platformSettings.setTiktokDiscloseContent(changes.discloseContent);
    if (changes.yourBrand !== undefined) platformSettings.setTiktokYourBrand(changes.yourBrand);
    if (changes.brandedContent !== undefined) platformSettings.setTiktokBrandedContent(changes.brandedContent);
    if (changes.aiGenerated !== undefined) platformSettings.setTiktokAiGenerated(changes.aiGenerated);
    if (changes.consentAgreed !== undefined) platformSettings.setTiktokConsentAgreed(changes.consentAgreed);
    if (changes.musicCheck !== undefined) platformSettings.setTiktokMusicCheck(changes.musicCheck);
    if (changes.contentCheck !== undefined) platformSettings.setTiktokContentCheck(changes.contentCheck);
  };

  // Build YouTube settings state
  const youtubeSettingsState: YouTubeSettingsState = {
    videoType: platformSettings.youtubeVideoType,
    title: platformSettings.youtubeTitle,
    description: platformSettings.youtubeDescription,
    visibility: platformSettings.youtubeVisibility,
    tags: platformSettings.youtubeTags,
    category: platformSettings.youtubeCategory,
    madeForKids: platformSettings.youtubeMadeForKids,
    allowEmbedding: platformSettings.youtubeAllowEmbedding,
    publicStatsViewable: platformSettings.youtubePublicStatsViewable,
    containsSyntheticMedia: platformSettings.youtubeContainsSyntheticMedia,
    hasPaidPromotion: platformSettings.youtubeHasPaidPromotion,
    notifySubscribers: platformSettings.youtubeNotifySubscribers,
    commentsEnabled: platformSettings.youtubeCommentsEnabled,
    commentModeration: platformSettings.youtubeCommentModeration,
    whoCanComment: platformSettings.youtubeWhoCanComment,
    commentSortBy: platformSettings.youtubeCommentSortBy,
    showLikeCount: platformSettings.youtubeShowLikeCount,
    shortsRemixing: platformSettings.youtubeShortsRemixing,
    recordingDate: platformSettings.youtubeRecordingDate,
    videoLocation: platformSettings.youtubeVideoLocation,
    license: platformSettings.youtubeLicense,
    videoLanguage: platformSettings.youtubeVideoLanguage,
    audioLanguage: platformSettings.youtubeAudioLanguage,
    captionCertification: platformSettings.youtubeCaptionCertification,
    titleDescLanguage: platformSettings.youtubeTitleDescLanguage,
    thumbnailMode: platformSettings.youtubeThumbnailMode,
    thumbnailUrl: platformSettings.youtubeThumbnailUrl,
    thumbnailMediaId: platformSettings.youtubeThumbnailMediaId,
    thumbnailFile: platformSettings.youtubeThumbnailFile,
    playlist: platformSettings.youtubePlaylist,
    allowedCountries: platformSettings.youtubeAllowedCountries,
    blockedCountries: platformSettings.youtubeBlockedCountries,
    firstComment: platformSettings.youtubeFirstComment,
    enableFirstComment: platformSettings.youtubeEnableFirstComment,
    publishAt: platformSettings.youtubePublishAt,
    scheduleRequested: platformSettings.youtubeScheduleRequested,
    captionTrack: platformSettings.youtubeCaption,
  };

  // Complete inverse of buildPostMetadata's YouTube section. Every field that
  // participates in the immutable fingerprint must round-trip with its
  // serialized type; otherwise an unchanged reload looks like a changed draft.
  // Only a versioned proof restores a declaration: a legacy boolean stays
  // unanswered instead of minting a declaration for a different post.
  const youtubeSettingsFromMetadata = (stored: Record<string, unknown>): Partial<YouTubeSettingsState> => {
    const text = (key: string) => typeof stored[key] === "string" ? stored[key] as string : undefined;
    const bool = (key: string) => typeof stored[key] === "boolean" ? stored[key] as boolean : undefined;
    const list = (key: string) => Array.isArray(stored[key])
      ? (stored[key] as unknown[]).filter((item): item is string => typeof item === "string").join(",")
      : text(key);
    const proof = youtubeDeclarationProofOf(stored);
    const comment = text("youtube_first_comment");
    const thumbnailMediaId = text("youtube_thumbnail_media_id") ?? null;
    const rawCaption = stored.youtube_caption;
    let captionTrack: YouTubeSettingsState["captionTrack"] = null;
    if (rawCaption && typeof rawCaption === "object" && !Array.isArray(rawCaption)) {
      const record = rawCaption as Record<string, unknown>;
      const language = typeof record.language === "string" ? record.language : null;
      const name = typeof record.name === "string" ? record.name : null;
      const format = record.format === "srt" || record.format === "vtt" ? record.format : null;
      if (language !== null && name !== null && format !== null) {
        if (typeof record.content === "string" && record.content.length > 0) {
          captionTrack = { language, name, format, content: record.content };
        } else {
          captionTrack = { language, name, format, alreadySubmitted: true };
        }
      }
    }
    return {
      videoType: (text("youtube_video_type") as "video" | "short" | undefined) ?? "video",
      title: text("youtube_title") ?? "",
      description: text("youtube_description") ?? "",
      tags: list("youtube_tags") ?? "",
      category: text("youtube_category") ?? "22",
      visibility: (text("youtube_visibility") as "public" | "unlisted" | "private" | undefined) ?? "private",
      madeForKids: proof?.made_for_kids ?? null,
      containsSyntheticMedia: proof?.contains_synthetic_media ?? null,
      allowEmbedding: bool("youtube_allow_embedding") ?? true,
      publicStatsViewable: bool("youtube_public_stats_viewable") ?? true,
      hasPaidPromotion: bool("youtube_has_paid_promotion") ?? false,
      notifySubscribers: bool("youtube_notify_subscribers") ?? true,
      recordingDate: text("youtube_recording_date") ?? "",
      license: (text("youtube_license") as "youtube" | "creativeCommon" | undefined) ?? "youtube",
      videoLanguage: text("youtube_video_language") ?? "",
      audioLanguage: text("youtube_audio_language") ?? "",
      allowedCountries: list("youtube_allowed_countries") ?? "",
      blockedCountries: list("youtube_blocked_countries") ?? "",
      firstComment: comment ?? "",
      enableFirstComment: Boolean(comment),
      thumbnailUrl: text("youtube_thumbnail_url") ?? "",
      thumbnailMediaId,
      thumbnailMode: thumbnailMediaId ? "upload" : "auto",
      publishAt: text("youtube_publish_at") ?? "",
      scheduleRequested: Boolean((text("youtube_publish_at") ?? "").trim()),
      playlist: text("youtube_playlist_id") ?? "",
      captionTrack,
    };
  };

  // Switching scheduled posts on one mounted route must not carry the previous
  // post's answers into a new save. Applying full defaults first resets every
  // control, then the stored metadata (if any) restores only proven values.
  const resetYoutubeSettings = () => youtubeSettingsFromMetadata({});

  // The YouTube panel writes the copy of YouTube, so the AI suggestions and
  // the description field write the copy of the platform as well.
  const handleYoutubePanelChange = (changes: Partial<YouTubeSettingsState>) => {
    handleYoutubeSettingsChange(changes);
    if (changes.description !== undefined) {
      platformSettings.setPlatformCaption("youtube", changes.description);
    }
  };

  const handleYoutubeSettingsChange = (changes: Partial<YouTubeSettingsState>) => {
    // A thumbnail has exactly one source. Switching between the URL field and
    // the owned media picker clears the other so the worker never sees two
    // competing instructions for the same thumbnails.set call.
    if (changes.thumbnailUrl !== undefined && changes.thumbnailUrl.length > 0) {
      platformSettings.setYoutubeThumbnailMediaId(null);
    }
    if (changes.thumbnailMediaId !== undefined && changes.thumbnailMediaId !== null) {
      platformSettings.setYoutubeThumbnailUrl("");
    }
    if (changes.videoType !== undefined) platformSettings.setYoutubeVideoType(changes.videoType);
    if (changes.title !== undefined) platformSettings.setYoutubeTitle(changes.title);
    if (changes.description !== undefined) platformSettings.setYoutubeDescription(changes.description);
    if (changes.visibility !== undefined) platformSettings.setYoutubeVisibility(changes.visibility);
    if (changes.tags !== undefined) platformSettings.setYoutubeTags(changes.tags);
    if (changes.category !== undefined) platformSettings.setYoutubeCategory(changes.category);
    if (changes.madeForKids !== undefined) platformSettings.setYoutubeMadeForKids(changes.madeForKids);
    if (changes.allowEmbedding !== undefined) platformSettings.setYoutubeAllowEmbedding(changes.allowEmbedding);
    if (changes.publicStatsViewable !== undefined) platformSettings.setYoutubePublicStatsViewable(changes.publicStatsViewable);
    if (changes.containsSyntheticMedia !== undefined) platformSettings.setYoutubeContainsSyntheticMedia(changes.containsSyntheticMedia);
    if (changes.hasPaidPromotion !== undefined) platformSettings.setYoutubeHasPaidPromotion(changes.hasPaidPromotion);
    if (changes.notifySubscribers !== undefined) platformSettings.setYoutubeNotifySubscribers(changes.notifySubscribers);
    if (changes.commentsEnabled !== undefined) platformSettings.setYoutubeCommentsEnabled(changes.commentsEnabled);
    if (changes.commentModeration !== undefined) platformSettings.setYoutubeCommentModeration(changes.commentModeration);
    if (changes.whoCanComment !== undefined) platformSettings.setYoutubeWhoCanComment(changes.whoCanComment);
    if (changes.commentSortBy !== undefined) platformSettings.setYoutubeCommentSortBy(changes.commentSortBy);
    if (changes.showLikeCount !== undefined) platformSettings.setYoutubeShowLikeCount(changes.showLikeCount);
    if (changes.shortsRemixing !== undefined) platformSettings.setYoutubeShortsRemixing(changes.shortsRemixing);
    if (changes.recordingDate !== undefined) platformSettings.setYoutubeRecordingDate(changes.recordingDate);
    if (changes.videoLocation !== undefined) platformSettings.setYoutubeVideoLocation(changes.videoLocation);
    if (changes.license !== undefined) platformSettings.setYoutubeLicense(changes.license);
    if (changes.videoLanguage !== undefined) platformSettings.setYoutubeVideoLanguage(changes.videoLanguage);
    if (changes.audioLanguage !== undefined) platformSettings.setYoutubeAudioLanguage(changes.audioLanguage);
    if (changes.captionCertification !== undefined) platformSettings.setYoutubeCaptionCertification(changes.captionCertification);
    if (changes.titleDescLanguage !== undefined) platformSettings.setYoutubeTitleDescLanguage(changes.titleDescLanguage);
    if (changes.thumbnailMode !== undefined) platformSettings.setYoutubeThumbnailMode(changes.thumbnailMode);
    if (changes.thumbnailUrl !== undefined) platformSettings.setYoutubeThumbnailUrl(changes.thumbnailUrl);
    if (changes.thumbnailMediaId !== undefined) platformSettings.setYoutubeThumbnailMediaId(changes.thumbnailMediaId);
    if (changes.thumbnailFile !== undefined) platformSettings.setYoutubeThumbnailFile(changes.thumbnailFile);
    if (changes.playlist !== undefined) platformSettings.setYoutubePlaylist(changes.playlist);
    if (changes.allowedCountries !== undefined) platformSettings.setYoutubeAllowedCountries(changes.allowedCountries);
    if (changes.blockedCountries !== undefined) platformSettings.setYoutubeBlockedCountries(changes.blockedCountries);
    if (changes.firstComment !== undefined) platformSettings.setYoutubeFirstComment(changes.firstComment);
    if (changes.enableFirstComment !== undefined) platformSettings.setYoutubeEnableFirstComment(changes.enableFirstComment);
    if (changes.publishAt !== undefined) {
      platformSettings.setYoutubePublishAt(changes.publishAt);
      if (changes.publishAt.trim().length > 0 && changes.scheduleRequested === undefined) {
        platformSettings.setYoutubeScheduleRequested(true);
      }
    }
    if (changes.scheduleRequested !== undefined) {
      platformSettings.setYoutubeScheduleRequested(changes.scheduleRequested);
    }
    if (changes.captionTrack !== undefined) {
      platformSettings.setYoutubeCaption(changes.captionTrack);
    }
  };

  // Restore the persisted source intent BEFORE the user can submit again.
  // This runs on reload, so the fingerprint computed from the hydrated form
  // still identifies the original submission rather than an empty draft.
  const youtubeChangeRef = useRef(handleYoutubeSettingsChange);
  youtubeChangeRef.current = handleYoutubeSettingsChange;
  const youtubeResetRef = useRef(resetYoutubeSettings);
  youtubeResetRef.current = resetYoutubeSettings;
  const setUploadMethodRef = useRef(setUploadMethod);
  setUploadMethodRef.current = setUploadMethod;
  // Clear a chosen cover whenever the single video changes or is removed so
  // video B never inherits video A's cover. Declared before the hydration effects
  // so initial edit/intent loads are not wiped.
  const activeVideoIdentityRef = useRef<string | null>(singleVideoIdentity);
  const hydratingIntentVideoRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = activeVideoIdentityRef.current;
    activeVideoIdentityRef.current = singleVideoIdentity;
    if (hydratingIntentVideoRef.current && singleVideoIdentity === hydratingIntentVideoRef.current) {
      hydratingIntentVideoRef.current = null;
      return;
    }
    if (prev !== null && prev !== singleVideoIdentity) {
      setInstagramCoverUrl("");
      coverUploadCoordinator.invalidate?.();
    }
  }, [singleVideoIdentity, setInstagramCoverUrl, coverUploadCoordinator]);

  // Deselecting the last Instagram account unmounts InstagramSettings before its
  // own effect can observe showCoverField flipping false; invalidate here when
  // Instagram loses eligibility/selection for a Reel cover while keeping ordinary
  // Step 2 <-> Step 3 navigation alive.
  const isInstagramEligible =
    isAdmin || (platformEligibility.find((e) => e.platform === "instagram")?.isEligible ?? true);
  const isInstagramVisible = !hiddenPlatforms.includes("instagram");
  const hasSelectedConnectedInstagramAccount = hasSelectedConnectedAccount(
    connectedAccounts,
    selectedAccountIds,
    "instagram",
  );
  const canCarryInstagramReelCover =
    hasSelectedConnectedInstagramAccount &&
    isInstagramEligible &&
    isInstagramVisible &&
    publishesAsReel &&
    canHaveCover &&
    !isStoryOnlyInstagramPost(platformSettings.instagramPostTypes);
  const prevCanCarryInstagramReelCoverRef = useRef(canCarryInstagramReelCover);
  useEffect(() => {
    const wasEligible = prevCanCarryInstagramReelCoverRef.current;
    prevCanCarryInstagramReelCoverRef.current = canCarryInstagramReelCover;
    if (wasEligible && !canCarryInstagramReelCover) {
      coverUploadCoordinator.invalidate?.();
    }
  }, [canCarryInstagramReelCover, coverUploadCoordinator]);

  useEffect(() => {
    if (!restoredIntent) return;
    youtubeChangeRef.current(youtubeResetRef.current());
    if (restoredIntent.youtubeSettings) {
      const stored = restoredIntent.youtubeSettings;
      youtubeChangeRef.current(youtubeSettingsFromMetadata(stored));
      // The cover is part of the submission: it is restored before the retry
      // fingerprint is computed, or the retry would look like a changed intent.
      const cover = stored.instagram_cover_url;
      setInstagramCoverUrl(typeof cover === "string" ? cover : "");
      // The copy of every platform and mirrored legacy fields are part of the
      // submission fingerprint, so restore both before comparing intents.
      replacePlatformCaptions(readPlatformCaptions(stored));
      setTiktokTitle(storedText(stored.tiktok_title));
      setTwitterCustomTitle(storedText(stored.twitter_custom_title));
      setFacebookReelDescription(storedText(stored.facebook_reel_description));
      setLinkedinDescription(storedText(stored.linkedin_description));
    }
    if (typeof restoredIntent.scheduleRequested === "boolean") {
      youtubeChangeRef.current({ scheduleRequested: restoredIntent.scheduleRequested });
    }
    if (restoredIntent.intake) {
      hydratingIntentVideoRef.current =
        restoredIntent.intake.uploadMethod === "url" &&
        restoredIntent.intake.urlMediaType === "video" &&
        restoredIntent.intake.videoUrl?.trim()
          ? `url:${restoredIntent.intake.videoUrl.trim()}`
          : null;
      setUploadMethodRef.current(restoredIntent.intake.uploadMethod ?? "local");
      setUrlMediaType(restoredIntent.intake.urlMediaType ?? "images");
      setImageUrls(restoredIntent.intake.imageUrls ?? "");
      setVideoUrl(restoredIntent.intake.videoUrl ?? "");
    }
  }, [
    restoredIntent,
    setInstagramCoverUrl,
    replacePlatformCaptions,
    setTiktokTitle,
    setTwitterCustomTitle,
    setFacebookReelDescription,
    setLinkedinDescription,
  ]);

  // Switching scheduled posts on one mounted route resets ALL YouTube controls
  // and declarations first. A legacy post with no proof cannot inherit the
  // previous post's Public visibility or answers; an untouched thumbnail or
  // first comment is restored from this post's own metadata.
  const hydratedEditMetadataRef = useRef<Record<string, unknown> | null>(null);
  useEffect(() => {
    if (!editMetadata || hydratedEditMetadataRef.current === editMetadata) return;
    hydratedEditMetadataRef.current = editMetadata;
    activeVideoIdentityRef.current = singleVideoIdentity;
    youtubeChangeRef.current(youtubeResetRef.current());
    youtubeChangeRef.current(youtubeSettingsFromMetadata(editMetadata));
    // The cover belongs to the post that carries it: switching posts must not
    // leave the previous post's cover on this one.
    coverUploadCoordinator.invalidate?.();
    setInstagramCoverUrl(
      typeof editMetadata.instagram_cover_url === "string" ? editMetadata.instagram_cover_url : "",
    );
    // The copy of every platform, and the legacy fields that also carry it.
    replacePlatformCaptions(readPlatformCaptions(editMetadata));
    setTiktokTitle(storedText(editMetadata.tiktok_title));
    setTwitterCustomTitle(storedText(editMetadata.twitter_custom_title));
    setFacebookReelDescription(storedText(editMetadata.facebook_reel_description));
    setLinkedinDescription(storedText(editMetadata.linkedin_description));
  }, [
    editMetadata,
    setInstagramCoverUrl,
    singleVideoIdentity,
    coverUploadCoordinator,
    replacePlatformCaptions,
    setTiktokTitle,
    setTwitterCustomTitle,
    setFacebookReelDescription,
    setLinkedinDescription,
  ]);

  const showRepairHistoryError = () => {
    showErrorToast(
      t("toast.repairHistoryTitle", "Check History"),
      t("toast.repairHistoryDesc", "The saved post changed or is no longer available for repair. Check History before trying again."),
    );
  };

  // A repair selection uses only the identity captured from the verified
  // refusal: a changed storage key can never widen it.
  const enterSameRowRepair = () => {
    if (!repairOffer) return;
    setRepairMode({ ...repairOffer });
    setRepairOffer(null);
  };

  // Validate and post
  const handlePost = async () => {
    if (submittingRef.current) return;
    // A cover upload in flight would be lost by a submission that reads the
    // metadata now: the post would publish without the picture the creator
    // just chose.
    if (coverUploading) {
      showErrorToast(
        t("toast.coverUploadPendingTitle", "The cover image is still uploading"),
        t("toast.coverUploadPendingDesc", "Wait for the cover image to finish uploading, then publish."),
      );
      return;
    }
    submittingRef.current = true;
    setIsPosting(true);

    try {
      // The stable id and the SOURCE intent are computed before any gate. A
      // reload after a lost acknowledgement must be able to find its own row
      // and compare intent without re-running quota, declaration or media
      // upload work that belongs to a brand-new submission.
      const submitId = getOrCreateSubmitId();
      const youtubeIntentMetadata = platformSettings.buildPostMetadata() as Record<string, unknown>;
      // Every stored publishing setting is part of the immutable intent. Only
      // the transport markers are excluded; nothing else is hand-picked, so a
      // new YouTube control cannot silently fall outside the fingerprint.
      const youtubeSettings = Object.fromEntries(
        Object.entries(youtubeIntentMetadata).filter(([key]) =>
          key !== "submit_id" && key !== "submit_fingerprint" && key !== "publish_enqueue_accepted"
        ),
      );
      const buildIntentEnvelope = (yt: Record<string, unknown>) =>
        canonicalIntentJson({
          platforms: [...selectedPlatforms].sort(),
          accountIds: [...selectedAccountIds].sort(),
          // Media order is publishing intent. The array is NOT sorted: reordering
          // a carousel is a different submission, not the same one retried.
          localMediaIds: files.map((file) => file.storagePath),
          // The external source identity, not a derived upload id, so recovery
          // never needs to upload the same URL again to match its own intent.
          intake: {
            uploadMethod,
            urlMediaType,
            imageUrls: imageUrls.trim(),
            videoUrl: videoUrl.trim(),
          },
          caption: caption.trim(),
          scheduledAt: scheduleEnabled && scheduledAt ? scheduledAt.toISOString() : null,
          scheduleTimezone: scheduleTimezone || null,
          youtube: yt,
        });
      const submitFingerprint = buildIntentEnvelope(fingerprintYoutubeSettings(youtubeSettings));
      const settledCaptionSummaryFingerprint =
        platformSettings.youtubeCaption?.alreadySubmitted
          ? buildIntentEnvelope(fingerprintYoutubeSettings({
            ...youtubeSettings,
            youtube_caption: {
              language: platformSettings.youtubeCaption.language.trim(),
              name: platformSettings.youtubeCaption.name.trim(),
              format: platformSettings.youtubeCaption.format,
            },
          }))
          : null;

      type RecoveredPost = {
        id: string;
        status: string;
        metadata: Record<string, unknown> | null;
        mediaFileIds: string[] | null;
        /** Server-owned, trigger-pinned acceptance stamp. */
        publishRequestedAt: string | null;
      };
      type PendingLookup =
        | { state: "none" }
        | { state: "found"; post: RecoveredPost }
        | { state: "conflict"; reason: "owner" | "intent" };

      // One owner-scoped read, used by BOTH the pre-flight recovery and the
      // duplicate-key readback. A foreign row and a changed immutable intent
      // are distinct visible refusals, never a silent second submission.
      const lookupPending = async (): Promise<PendingLookup> => {
        const { data: pending, error: pendingError } = await supabase
          .from("posts")
          .select("id, user_id, status, metadata, publish_requested_at, media_file_ids")
          .eq("id", submitId)
          .eq("user_id", user?.id ?? "")
          .maybeSingle();
        if (pendingError) throw pendingError;
        if (!pending) return { state: "none" };
        if (repairMode && (pending.id !== submitId || pending.user_id !== user?.id || pending.publish_requested_at !== null)) {
          return { state: "conflict", reason: "owner" };
        }
        const existingMetadata = pending.metadata as Record<string, unknown> | null;
        if (existingMetadata?.submit_id !== submitId) return { state: "conflict", reason: "owner" };
        const existingCaption = existingMetadata?.youtube_caption as Record<string, unknown> | undefined;
        const captionWasScrubbedOnSettlement =
          Boolean(existingCaption && typeof existingCaption === "object" && !("content" in existingCaption));
        const fingerprintMatches =
          existingMetadata?.submit_fingerprint === (repairMode?.fingerprint ?? submitFingerprint) ||
          (!repairMode && captionWasScrubbedOnSettlement &&
            settledCaptionSummaryFingerprint !== null &&
            normalizeStoredFingerprintCaptionSummary(existingMetadata?.submit_fingerprint) ===
              settledCaptionSummaryFingerprint);
        if (!fingerprintMatches) {
          return { state: "conflict", reason: "intent" };
        }
        return {
          state: "found",
          post: {
            id: String(pending.id),
            status: String(pending.status),
            metadata: existingMetadata,
            mediaFileIds: pending.media_file_ids,
            publishRequestedAt: typeof pending.publish_requested_at === "string"
              ? pending.publish_requested_at
              : null,
          },
        };
      };
      const refusePending = (lookup: Extract<PendingLookup, { state: "conflict" }>) => {
        if (lookup.reason === "owner") {
          showErrorToast(
            t("toast.submitConflictTitle", "Submission conflict"),
            t("toast.submitConflictDesc", "This submission belongs to another request. Review it before publishing again."),
          );
        } else {
          showErrorToast(
            t("toast.submitIntentChangedTitle", "Submission changed"),
            t("toast.submitIntentChangedDesc", "The draft changed after it was submitted. Review the saved post before publishing again."),
          );
        }
      };

      let recoveredPost: RecoveredPost | null = null;
      let pendingWasNone = false;
      let repairTarget: RecoveredPost | null = null;
      if (!editPostId && repairMode) {
        const original = nonCopyIntentIdentity(repairMode.fingerprint);
        if (!user || repairMode.postId !== submitId || acceptedSubmitIds.has(submitId) || scheduleEnabled ||
            !original || original !== nonCopyIntentIdentity(submitFingerprint) || !hasUnsplashImages) {
          logRecoveredSubmissionRefused(repairMode.postId, "repair_conflict");
          showRepairHistoryError();
          return;
        }
        if (!isAttributionValid) {
          logRecoveredSubmissionRefused(repairMode.postId, "attribution_required");
          showErrorToast(t("toast.attributionRequiredTitle", "Attribution required"), unsplashValidationError ?? "");
          return;
        }
        let lookup: PendingLookup | null = null;
        try {
          lookup = await lookupPending();
        } catch {
          lookup = null;
        }
        if (lookup === null) {
          logRecoveredSubmissionRefused(repairMode.postId, "repair_read_failed");
          showRepairHistoryError();
          return;
        }
        if (lookup.state !== "found" || lookup.post.status !== "pending" || lookup.post.publishRequestedAt !== null ||
            !lookup.post.mediaFileIds?.length || lookup.post.mediaFileIds.some(id => !id) ||
            (uploadMethod === "local" && canonicalIntentJson(lookup.post.mediaFileIds) !== canonicalIntentJson(files.map(file => file.storagePath)))) {
          logRecoveredSubmissionRefused(repairMode.postId, "repair_conflict");
          showRepairHistoryError();
          return;
        }
        repairTarget = lookup.post;
      } else if (!editPostId) {
        const lookup = await lookupPending();
        if (lookup.state === "conflict") {
          // Never overwrite the accepted snapshot with a rejected draft.
          refusePending(lookup);
          return;
        }
        if (lookup.state === "none") {
          pendingWasNone = true;
        }
        if (lookup.state === "found") {
          recoveredPost = lookup.post;
          // Rehydrate the full YouTube form from the immutable stored intent
          // so a reload after a lost acknowledgement restores what the creator
          // actually submitted, including the thumbnail source and declarations.
          const stored = (lookup.post.metadata ?? {}) as Record<string, unknown>;
          handleYoutubeSettingsChange(youtubeSettingsFromMetadata(stored));
          replacePlatformCaptions(readPlatformCaptions(stored));
          setTiktokTitle(storedText(stored.tiktok_title));
          setTwitterCustomTitle(storedText(stored.twitter_custom_title));
          setFacebookReelDescription(storedText(stored.facebook_reel_description));
          setLinkedinDescription(storedText(stored.linkedin_description));
        }
      }

      if (!recoveredPost && !validatePost(unsplashValidationError, composerReadiness.hasCharacterLimitError, composerReadiness.everyTargetHasCopy)) return;
      const clearSubmittedDraft = captureDraftCleanup();

      if (!recoveredPost && selectedPlatforms.includes("youtube")) {
      const missingDeclarations = missingYoutubeDeclarations(platformSettings.buildPostMetadata());
      if (missingDeclarations.length > 0) {
        showErrorToast(
          t("youtube.declarationRequiredTitle", "Missing YouTube declarations"),
          t("youtube.declarationRequiredDesc", "Choose Yes or No for both the audience and synthetic-media declarations before publishing."),
        );
        return;
      }
    }

      let mediaFileIds: string[] = repairTarget?.mediaFileIds ?? [];
      if (!recoveredPost) {
        const hasComposioYouTubeTarget = connectedAccounts.some((account) =>
          selectedAccountIds.includes(account.id) && account.platform === "youtube" &&
          (account as typeof account & { auth_provider?: string }).auth_provider === "composio"
        );
        if (hasComposioYouTubeTarget) {
          // Managed YouTube dispatch is disabled unconditionally: the provider
          // cannot send the mandatory declarations (yes or no) and the
          // exactly-once pre-execute receipt is not proven.
          showErrorToast(
            t("youtube.composioDispatchUnavailableTitle", "Managed YouTube publishing unavailable"),
            t("youtube.composioDispatchUnavailableDesc", "A Composio-managed YouTube channel cannot publish yet. Use a native channel."),
          );
          return;
        }

        // There is NO quota preflight here.
        //
        // The browser used to count its own posts and refuse the submit
        // before the server was asked. That count was the count of the
        // CREATION day in the zone of the BROWSER, while the server counts
        // the PUBLISH day in the zone of the ACCOUNT: the two disagree at
        // the edges of a day, and the browser was the one that refused.
        //
        // The server is the authority now. It refuses the write with the
        // reason of section 4.9, and the refusal is shown with the limit the
        // customer reached.

        if (selectedPlatforms.includes("tiktok")) {
          const tiktokError = platformSettings.validateTiktokSettings(hasVideo);
          if (tiktokError) {
            showErrorToast(t("toast.tiktokValidationFailed", "TikTok validation failed"), tiktokError);
            return;
          }
        }

        if (selectedPlatforms.includes("pinterest")) {
          const pinterestError = platformSettings.validatePinterestSettings();
          if (pinterestError) {
            showErrorToast(t("toast.pinterestValidationFailed", "Pinterest validation failed"), pinterestError);
            return;
          }
        }

        if (selectedPlatforms.includes("youtube")) {
          const youtubeError = platformSettings.validateYoutubeSettings(
            new Date(),
            scheduleEnabled && scheduledAt ? scheduledAt : null,
          );
          if (youtubeError) {
            showErrorToast(t("youtube.scheduleInvalidTitle", "Invalid YouTube schedule"), youtubeError);
            return;
          }
        }

        if (!repairTarget) {
          if (files.some((file) => !file.uploaded || !file.storagePath)) {
            throw new Error("Every selected media item must finish uploading and have a media ID. The post was not saved.");
          }
          mediaFileIds = files.map((file) => file.storagePath!);
        }

        if (!repairTarget && uploadMethod === "url") {
          // The same parser the Reel eligibility uses, so the media the post
          // carries and the media the cover was offered for are the same.
          const entries = mediaIntake.urlMediaEntries({ urlMediaType, imageUrls, videoUrl });
          const imageEntries = entries.filter((entry) => entry.kind === "image");
          const videoEntries = entries.filter((entry) => entry.kind === "video");
          if (imageEntries.length > 0) {
            const uploaded = await Promise.all(imageEntries.map((entry) => uploadUrlToStorage(entry.url, "image")));
            mediaFileIds = [...mediaFileIds, ...uploaded.map((upload) => upload.id)];
          }
          if (videoEntries.length > 0) {
            const uploaded = await uploadUrlToStorage(videoEntries[0].url, "video");
            mediaFileIds = [...mediaFileIds, uploaded.id];
          }
        }

        if (pendingWasNone) {
          sessionStorage.setItem(intentSnapshotKey, JSON.stringify({
            fingerprint: submitFingerprint,
            youtubeSettings: youtubeIntentMetadata,
            scheduleRequested: platformSettings.youtubeScheduleRequested,
            intake: { uploadMethod, urlMediaType, imageUrls: imageUrls.trim(), videoUrl: videoUrl.trim() },
          }));
        }
      }

      // Defensive: derive platforms from selected accounts (prevents empty platforms edge-cases)
      const platformsForInsert = Array.from(
        new Set(
          selectedAccountIds
            .map((id) => connectedAccounts.find((a) => a.id === id)?.platform)
            .filter(Boolean)
        )
      ) as Platform[];

      const postPayload = {
        ...(editPostId ? {} : { id: submitId }),
        user_id: user?.id,
        caption: caption.trim() || null,
        platforms: platformsForInsert,
        media_file_ids: mediaFileIds.length > 0 ? mediaFileIds : null,
        scheduled_at: scheduleEnabled && scheduledAt ? scheduledAt.toISOString() : null,
        // Recorded with the save, new or edited, so the scheduler publishes the post even if
        // enqueue-post-publish is never reached. The database pins it to its own clock.
        publish_requested_at: scheduleEnabled && scheduledAt ? null : new Date().toISOString(),
        status: scheduleEnabled && scheduledAt ? "scheduled" : "pending",
        metadata: {
          ...platformSettings.buildPostMetadata(),
          submit_id: submitId,
          submit_fingerprint: submitFingerprint,
          schedule_timezone: scheduleTimezone || null,
        },
      };

      let post: any;

      if (editPostId) {
        // Update existing post
        const { data, error } = await supabase
          .from("posts")
          .update(postPayload)
          .eq("id", editPostId)
          .select()
          .single();
        if (error) {
          // An edit can also be refused: the post is moved to a day that is
          // full, or a queued retry owns it. The refusal carries the quota of
          // the day, so the customer reads the limit they reached.
          const refusal = parsePostQuotaError(error);
          if (refusal) {
            showErrorToast(
              t("toast.postLimitReached", "Post limit reached"),
              formatQuotaMessage(refusal),
            );
            return;
          }
          throw error;
        }
        post = data;
      } else if (repairTarget) {
        // Explicit same-row repair: ONE conditional UPDATE in feature
        // infrastructure writes the corrected copy AND the acceptance stamp
        // together. The original id, owner, pending status and unstamped
        // request are part of the WHERE clause, so a concurrent acceptance or
        // competing repair matches zero rows. Only the verified winner may
        // reach the single enqueue below; the database pins the stamp to its
        // own clock and enqueue-post-publish reuses it.
        const currentMetadata = postPayload.metadata as Record<string, unknown>;
        const repairedMetadata: Record<string, unknown> = {
          ...repairTarget.metadata,
          submit_fingerprint: submitFingerprint,
        };
        for (const key of REPAIR_COPY_METADATA_KEYS) {
          if (key in currentMetadata) repairedMetadata[key] = currentMetadata[key];
          else delete repairedMetadata[key];
        }
        const outcome = await repairRecoveredPost({
          postId: repairTarget.id,
          ownerId: user?.id ?? "",
          caption: postPayload.caption,
          metadata: repairedMetadata as Json,
          publishRequestedAt: postPayload.publish_requested_at,
          submitId,
          submitFingerprint,
          expectedMediaFileIds: repairTarget.mediaFileIds,
        });
        if (outcome.state !== "accepted") {
          logRecoveredSubmissionRefused(
            repairTarget.id,
            outcome.state === "conflict" ? "repair_conflict" : "repair_write_failed",
          );
          showRepairHistoryError();
          return;
        }
        post = outcome.post;
      } else if (recoveredPost) {
        // The row is already ours with the same source intent. No second
        // insert, no new quota charge, no re-upload of the same media.
        post = {
          id: recoveredPost.id,
          metadata: recoveredPost.metadata,
          status: recoveredPost.status,
          publish_requested_at: recoveredPost.publishRequestedAt,
        };
      } else {
        // Create new post (DB trigger also enforces quota server-side)
        const { data, error } = await supabase
          .from("posts")
          .insert(postPayload)
          .select()
          .single();
        if (error) {
          // The database refused the post and said why. The refusal carries
          // the quota of the day that is full, so the customer reads the
          // limit they reached instead of a sentence about "post limit".
          const refusal = parsePostQuotaError(error);
          if (refusal) {
            showErrorToast(
              t("toast.postLimitReached", "Post limit reached"),
              formatQuotaMessage(refusal),
            );
            return;
          }
          if (error.code === "23505") {
            // The insert committed but its acknowledgement was lost. The same
            // owner-scoped read and intent check decide whether this row is
            // ours; no second insert is attempted either way.
            const lookup = await lookupPending();
            if (lookup.state === "found") {
              // The duplicate-key path MUST feed the same recovery state as the
              // preflight path, or the accepted stamp is ignored and a second
              // enqueue is sent for this already-accepted intent.
              recoveredPost = lookup.post;
              post = lookup.post;
            } else if (lookup.state === "conflict") {
              refusePending(lookup);
              return;
            } else throw error;
          } else {
            throw error;
          }
        } else {
          post = data;
        }
      }

      // Save field suggestions for future reuse (fire and forget)
      const saveFieldSuggestions = async () => {
        try {
          const db = supabase as any;
          const uid = user?.id;
          if (!uid) return;

          const saveSuggestion = async (fieldType: string, value: string, platform: string | null, isComma = false) => {
            if (!value.trim()) return;
            const vals = isComma ? value.split(",").map(v => v.trim()).filter(Boolean) : [value.trim()];
            for (const val of vals) {
              let q = db.from("saved_field_suggestions").select("id, use_count").eq("user_id", uid).eq("field_type", fieldType).eq("value", val);
              q = platform ? q.eq("platform", platform) : q.is("platform", null);
              const { data: existing } = await q.maybeSingle();
              if (existing) {
                await db.from("saved_field_suggestions").update({ use_count: existing.use_count + 1, last_used_at: new Date().toISOString() }).eq("id", existing.id);
              } else {
                await db.from("saved_field_suggestions").insert({ user_id: uid, field_type: fieldType, value: val, platform });
              }
            }
          };

          
          if (platformSettings.facebookReelCollaborator) await saveSuggestion("collaborator", platformSettings.facebookReelCollaborator, "facebook");
          if (platformSettings.instagramCollaborator) await saveSuggestion("collaborator", platformSettings.instagramCollaborator, "instagram");
        } catch (e) {
          console.warn("[CreatePost] Failed to save field suggestions:", e);
        }
      };
      saveFieldSuggestions();

      let completionStatus: SavedPostCompletion["status"] = scheduleEnabled && scheduledAt ? "scheduled" : "submitted";
      const recoveredStatus = recoveredPost?.status;
      // The SERVER stamp is the acceptance authority. A row whose
      // publish_requested_at is set was already accepted, even if the worker
      // has not started yet and the browser never saw the enqueue response.
      const alreadyAccepted = recoveredPost !== null && (
        recoveredPost.publishRequestedAt !== null ||
        recoveredStatus === "scheduled" ||
        recoveredStatus === "processing" ||
        recoveredStatus === "completed" ||
        recoveredStatus === "failed" ||
        acceptedSubmitIds.has(submitId)
      );
      if (!scheduleEnabled || !scheduledAt) {
        if (alreadyAccepted) {
          // The first submission already reached the worker (or the scheduler
          // owns it). A second enqueue would be a duplicate request for the
          // same intent, so only the receipt is reported again.
          trackPublishingPost(post.id, []);
          toast({
            title: t("toast.publishedAlreadyTitle", "Already submitted"),
            description: t("toast.publishedAlreadyDesc", "This post was already submitted. Check History for its status."),
          });
        } else {
          // A recovered row the server has not stamped is still an unaccepted
          // submission. Enqueuing it with a caption the composer itself
          // refuses would publish text the credit rules reject. The row and
          // its identity stay untouched, so the owner can repair the copy or
          // check History instead of an enqueue going out behind their back.
          if (hasUnsplashImages && !isAttributionValid) {
            // The refusal is diagnostic and must outlive the toast: one
            // structured record with only the fixed codes and the verified
            // row id, sent before the owner is told.
            logRecoveredSubmissionRefused(post.id);
            showErrorToast(
              t("toast.attributionRequiredTitle", "Attribution required"),
              unsplashValidationError ?? "",
            );
            // Only a recovered pending UNSTAMPED row gets the explicit
            // same-row repair offer. The offer binds the server-verified row
            // id and its stored intent fingerprint; until the owner chooses
            // it, the stored retry keys, the saved intent and the row stay
            // untouched.
            const recoveredFingerprint = recoveredPost?.metadata?.submit_fingerprint;
            if (
              recoveredPost &&
              recoveredPost.publishRequestedAt === null &&
              recoveredPost.status === "pending" &&
              typeof recoveredFingerprint === "string" &&
              recoveredFingerprint.length > 0
            ) {
              setRepairOffer({ postId: post.id, fingerprint: recoveredFingerprint });
            }
            return;
          }
        // Track this post for realtime updates
        trackPublishingPost(post.id, platformsForInsert);

        const acceptance = await enqueuePostPublish({ postId: post.id, mode: "publish_now" });
        if (acceptance.accepted === false) {
          completionStatus = "unconfirmed";
          if (acceptance.reason !== "error") clearPublishingPost(post.id);
          // A refusal of the quota is a decision, not an unknown: the post will
          // never publish, so the owner is told the limit they reached instead
          // of a sentence about a request that could not be confirmed. The
          // draft is NOT cleared here: the post row is already written, so
          // the caption and the media of the composer stay available for the
          // owner who wants to move the post to another day.
          const quotaRefusal = acceptance.refusal ?? null;
          const notice = toast({
            title: t("toast.publishingIssueTitle", "Publishing issue"),
            description: quotaRefusal
              ? formatQuotaMessage(quotaRefusal)
              : t("common:publishing.unconfirmed", "Could not confirm the publish request. Check History for its status."),
            variant: "destructive",
          });
          if (quotaRefusal) {
            // A DETERMINISTIC refusal is a decision, not an unknown: the post
            // will never publish on its own, so the owner is put ON the
            // persisted row instead of being sent to History for a post that
            // never ran. The composer opens that row in edit mode, so the
            // next submit UPDATES it — and can move it to a day that still
            // has capacity — instead of inserting a second post.
            //
            // The submit identity is released here: the next submission is a
            // new intent on a row that already exists, and the old identity
            // would make the database reject the update as a duplicate.
            clearSubmitId(submitId);
            navigate(`/post?edit=${post.id}`, {
              replace: true,
              state: { quotaRedirect: { postId: post.id, toastId: notice?.id } },
            });
            // The draft stays in the composer and the row stays in the
            // database: returning early keeps both, and keeps the composer
            // out of the "unconfirmed" completion screen.
            return;
          }
        } else {
          toast({
            title: t("common:publishing.submitted", "Submitted, publishing"),
            description: t("toast.checkHistory", "Check the History page for real-time status updates."),
          });
          // The server's publish_requested_at (pinned at insert by the trigger
          // or stamped by the RPC) is the sole durable acceptance. No browser
          // metadata write is needed or trusted: a conditional JSON marker
          // written after the response would neither fence a racing replay nor
          // cover the lost-acknowledgement window before the worker starts.
          acceptedSubmitIds.add(submitId);
        }
        }
      } else {
        const actionLabel = editPostId
          ? t("toast.postUpdatedScheduled", "Post updated & scheduled!")
          : t("toast.postScheduled", "Post scheduled!");
        showSuccessToast(
          actionLabel,
          t("toast.scheduledDesc", "Your post will be published on {{date}} at {{time}}.", {
            date: scheduledAt.toLocaleDateString(),
            time: scheduledAt.toLocaleTimeString(),
          })
        );
      }

      clearSubmittedDraft();
      clearSubmitId(submitId);
      onSaved({ postId: post.id, status: completionStatus });

    } catch (error) {
      console.error("Post error:", error);
      showErrorToast(t("toast.postFailed", "Post failed"), error);
    } finally {
      submittingRef.current = false;
      setIsPosting(false);
    }
  };

  // The copy the previewed platform publishes: its own, or the master copy.
  const effectivePreviewPlatform =
    previewPlatform && selectedPlatforms.includes(previewPlatform)
      ? previewPlatform
      : (selectedPlatforms[0] ?? null);
  const previewDescriptor = effectivePreviewPlatform
    ? composerReadiness.copyDescriptors.find(
      (entry) => entry.platform === effectivePreviewPlatform,
    ) ?? null
    : null;
  const previewCaption =
    previewDescriptor && previewDescriptor.overridable && previewDescriptor.value.trim().length > 0
      ? previewDescriptor.value
      : caption;
  const previewIsOverride = Boolean(
    previewDescriptor && previewDescriptor.overridable && previewDescriptor.value.trim().length > 0,
  );

  // The settings of the platform, shown under the copy of the platform.
  const platformSettingsProps: PlatformSettingsSectionProps = {
    uploadMethod,
    files,
    publishesAsReel,
    canHaveCover,
    coverUploadCoordinator,
    caption,
    setCaption: setCaption,
    hasVideo,
    hasOnlyImages,
    selectedPlatforms,
    selectedAccountIds,
    connectedAccounts,
    platformSettings,
    tiktokSettingsState,
    onTiktokSettingsChange: handleTiktokSettingsChange,
    youtubeSettingsState,
    onYoutubeSettingsChange: handleYoutubePanelChange,
    youtubeThumbnails,
    musicCopyright: {
      isChecking: isCheckingMusic,
      result: musicCopyrightResult,
      checkMusicCopyright,
    },
    isPosting,
    scheduleEnabled,
    toast,
    supabase,
    flags,
    onPost: handlePost,
    ineligiblePlatforms: isAdmin
      ? []
      : Array.from(
          new Set([
            ...(mediaAnalysis && !mediaAnalysis.isTextOnly
              ? platformEligibility.filter((e) => !e.isEligible).map((e) => e.platform)
              : []),
            ...composerReadiness.ineligibleTargets,
          ]),
        ),
    hiddenPlatforms,
  };

  return (
    <>
      <div className="space-y-6 pb-8">
        <CreatePostHeader
          onDiscardDraft={isPosting ? undefined : onStartNewPost}
          hasDraft={!!(caption || files.length > 0 || selectedAccountIds.length > 0)}
          selectedPlatforms={selectedPlatforms}
          connectedAccounts={connectedAccounts}
          selectedAccountIds={selectedAccountIds}
        />

        {editLoadError && (
          <div role="alert" className="rounded-lg border border-destructive bg-destructive/10 p-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-destructive">{editLoadError}</p>
            <Button type="button" variant="outline" onClick={retryEditPost} disabled={isLoadingEditPost}>
              {t("actions.retryLoad", "Retry loading")}
            </Button>
          </div>
        )}

        <ComposerComplianceBar
          items={composerReadiness.complianceItems}
          warnings={composerReadiness.warnings}
          firstIncompletePlatform={composerReadiness.firstIncompletePlatform}
          onOpenPlatform={openPlatformSettings}
        />

        <fieldset disabled={isPosting} className="contents">
          <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_380px]">
            {/* LEFT COLUMN: targets, content, caption */}
            <div className="space-y-6">
              <AccountSelectionSidebar
                availableAccounts={availableAccounts}
                accountsByPlatform={accountsByPlatform}
                filteredAccountsForUploadMethod={filteredAccountsForUploadMethod}
                allPlatforms={allPlatforms}
                selectedAccountIds={selectedAccountIds}
                selectedPlatforms={selectedPlatforms}
                platformFilter={platformFilter}
                caption={caption}
                hasOnlyImages={hasOnlyImages}
                accountsLoading={accountsLoading}
                onAccountToggle={handleAccountToggle}
                onSelectAllPlatform={handleSelectAllPlatform}
                onPlatformFilterToggle={handlePlatformFilterToggle}
                onClearFilter={() => setPlatformFilter([])}
                platformEligibility={platformEligibility}
                mediaAnalysis={mediaAnalysis}
                targetPlatforms={composerTargetPlatforms}
                activePlatforms={selectedPlatforms}
                onTogglePlatform={handleTogglePlatform}
                onConfigurePlatform={openPlatformSettings}
                platformMissing={missingByPlatform}
                ineligibleTargetPlatforms={composerReadiness.ineligibleTargets}
              />

              <section className="rounded-lg border border-border bg-card p-4 sm:p-5 space-y-4">
                <h2 className="text-[10px] font-bold uppercase tracking-[0.06em] text-muted-foreground">
                  {t("composer.content.title", "CONTENT & UPLOAD SOURCE")}
                </h2>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <UploadMethodSelector
                    uploadMethod={uploadMethod}
                    setUploadMethod={handleUploadMethodChange}
                    setSelectedAccountIds={setSelectedAccountIds}
                    connectedAccounts={connectedAccounts}
                    isDragActive={isDragging}
                  />
                  <ComposerMediaActions
                    setFiles={setFiles}
                    uploadFileToStorage={uploadFileToStorage}
                    user={user}
                    currentFileCount={files.length}
                    onMediaAdded={() => {
                      if (uploadMethod !== "local") {
                        handleUploadMethodChange("local");
                      }
                    }}
                  />
                </div>

                <MediaUploadArea
                  uploadMethod={uploadMethod}
                  files={files}
                  isDragging={isDragging}
                  isUploading={isUploading}
                  selectedPlatforms={selectedPlatforms}
                  urlMediaType={urlMediaType}
                  setUrlMediaType={setUrlMediaType}
                  imageUrls={imageUrls}
                  setImageUrls={setImageUrls}
                  videoUrl={videoUrl}
                  setVideoUrl={setVideoUrl}
                  fileInputRef={fileInputRef}
                  onFileSelect={handleFileSelect}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onRemoveFile={removeFile}
                  onOpenCropper={mediaEditors.openCropper}
                  onOpenCompressor={mediaEditors.openCompressor}
                  onImageCropRequest={mediaEditors.handleImageCropRequest}
                  onReorderFiles={setFiles}
                  mediaAnalysis={mediaAnalysis}
                  platformEligibility={platformEligibility}
                  allPlatforms={allPlatforms}
                />

                <ComposerFormatBar
                  value={activeFormat}
                  onChange={handleFormatChange}
                  disabled={isPosting}
                />

                {files.length > 0 && (
                  <MediaSummaryBanner
                    analysis={mediaAnalysis}
                    eligibleCount={eligiblePlatforms.length}
                    totalPlatforms={allPlatforms.length}
                  />
                )}

                {mediaEditors.processingJobs.length > 0 && (
                  <ProcessingStatusPanel
                    jobs={mediaEditors.processingJobs}
                    onRetry={mediaEditors.onRetryJob}
                    onDismiss={mediaEditors.onDismissJob}
                    onClear={mediaEditors.onClearJobs}
                  />
                )}
              </section>

              <section
                ref={workbenchRef}
                className="rounded-lg border border-border bg-card p-4 sm:p-5 space-y-4 scroll-mt-4"
              >
                <h2 className="text-[10px] font-bold uppercase tracking-[0.06em] text-muted-foreground">
                  {t("composer.caption.title", "CAPTION WORKBENCH (MASTER OR OVERRIDE)")}
                </h2>
                <ComposerCaptionWorkbench
                  masterCaption={caption}
                  setMasterCaption={setCaption}
                  copyOverrides={copyOverrides}
                  onOverrideChange={handleCopyOverrideChange}
                  copyDescriptors={composerReadiness.copyDescriptors}
                  activePlatform={activeCopyPlatform}
                  onActivePlatformChange={setActiveCopyPlatform}
                  onPreviewPlatformChange={setPreviewPlatform}
                  selectedPlatforms={selectedPlatforms}
                  twitterUnlimited={platformSettings.twitterThreadMode || platformSettings.twitterPostAsLongTweet}
                  aiModel={profile?.ai_model}
                  showSuccessToast={showSuccessToast}
                  unsplashAttribution={unsplashAttribution}
                  masterAttributionValid={isMasterCaptionValid}
                  captionCreditStatus={captionCreditStatus}
                  platformSettingsProps={platformSettingsProps}
                  isPosting={isPosting}
                />
                {activeCopyPlatform === "tiktok" && selectedPlatforms.includes("tiktok") && hasVideo && files.find(f => f.fileType === "video") && (
                  <div className="mt-4">
                    <TikTokForYouPreview
                      caption={composerReadiness.effectiveCaptions.tiktok ?? caption}
                      mediaFile={{
                        previewUrl: files.find(f => f.fileType === "video")!.previewUrl,
                        fileType: "video"
                      }}
                      username={connectedAccounts.find(a => a.platform === "tiktok" && selectedAccountIds.includes(a.id))?.platform_username || "your_account"}
                      avatarUrl={connectedAccounts.find(a => a.platform === "tiktok" && selectedAccountIds.includes(a.id))?.avatar_url || undefined}
                      soundName={copyOverrides.tiktok || t("preview.originalSound", "Original sound")}
                    />
                  </div>
                )}
              </section>
            </div>

            {/* RIGHT RAIL: preview and schedule */}
            <div className="space-y-4 lg:sticky lg:top-6">
              <ComposerPreviewCard
                selectedPlatforms={selectedPlatforms}
                previewPlatform={effectivePreviewPlatform}
                onPreviewPlatformChange={setPreviewPlatform}
                caption={previewCaption}
                isOverride={previewIsOverride}
                mediaFiles={previewMediaFiles}
                username={profile?.full_name || connectedAccounts[0]?.platform_username || t("actions.defaultAccount", "Your Account")}
                platformIdentities={previewIdentitiesByPlatform}
              />

              <SchedulingSection
                isOpen={schedulingOpen}
                onOpenChange={setSchedulingOpen}
                scheduleEnabled={scheduleEnabled}
                setScheduleEnabled={setScheduleEnabled}
                scheduledAt={scheduledAt}
                setScheduledAt={setScheduledAt}
                scheduleTimezone={scheduleTimezone}
                setScheduleTimezone={setScheduleTimezone}
                selectedPlatforms={selectedPlatforms}
              />

              {quotaDayLooksFull(postQuota) && (
                <p
                  role="status"
                  data-testid="post-quota-hint"
                  className="rounded-md border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                >
                  {formatQuotaHint()}
                </p>
              )}
            </div>
          </div>
        </fieldset>

        {repairOffer && (
          <div
            role="status"
            data-testid="composer-repair-offer"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-400/40 bg-amber-500/10 p-4"
          >
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">
                {t("composer.recovery.repairTitle", "Saved post without attribution")}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(
                  "composer.recovery.repairBody",
                  "This post was saved without the required Unsplash credit. Choose Repair this post, then restore the photographer credit in the text, then choose Post Now.",
                )}
              </p>
            </div>
            <Button type="button" variant="outline" onClick={enterSameRowRepair} disabled={isPosting}>
              {t("composer.recovery.repairAction", "Repair this post")}
            </Button>
          </div>
        )}

        <ComposerReadinessDock
          checklist={composerReadiness.checklist}
          quotaLooksFull={quotaDayLooksFull(postQuota)}
          onOpenPlatform={openPlatformSettings}
          onDiscard={onStartNewPost}
          discardDisabled={isPosting}
          actions={
            <PostActions
              docked
              isPosting={isPosting}
              isUploading={isUploading}
              hasCharacterError={composerReadiness.hasCharacterLimitError}
              selectedAccountIds={selectedAccountIds}
              scheduleEnabled={scheduleEnabled}
              scheduledAt={scheduledAt}
              selectedPlatforms={selectedPlatforms}
              caption={caption}
              mediaFiles={previewMediaFiles}
              username={profile?.full_name || connectedAccounts[0]?.platform_username || t("actions.defaultAccount", "Your Account")}
              platformIdentities={previewIdentitiesByPlatform}
              previewOpen={previewOpen}
              setPreviewOpen={setPreviewOpen}
              onPost={handlePost}
              // The receipt of a pending recovery must stay clickable even
              // when the restored text no longer satisfies the current credit
              // rules: the owner-scoped lookup and the immutable intent
              // comparison inside handlePost decide what the click may do.
              hasAttributionError={hasUnsplashImages && !isAttributionValid && !pendingRecovery}
            />
          }
        />

        {/* Media Editor Dialogs */}
        <MediaEditorDialogs
          cropperState={mediaEditors.cropperState}
          compressorState={mediaEditors.compressorState}
          selectedPlatforms={selectedPlatforms}
          onCloseCropper={mediaEditors.closeCropper}
          onCloseCompressor={mediaEditors.closeCompressor}
          onCropComplete={mediaEditors.handleCropComplete}
          onCompressComplete={mediaEditors.handleCompressComplete}
        />
      </div>
    </>
  );
}
