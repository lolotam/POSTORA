import { useTranslation } from "react-i18next";
import "@/i18n";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { motion } from "framer-motion";
import { CommentManagerPanel } from "@/components/comments/CommentManagerPanel";
import { AutomationHandlerCard } from "@/components/messaging/AutomationHandlerCard";
import { useSocialAccounts } from "@/hooks/useSocialAccounts";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { GradientDivider, Reveal, GradientRingCard } from "@/components/fx";
import { CheckCircle2, ExternalLink } from "lucide-react";
import { PlatformIcon } from "@/components/PlatformIcon";
import { cn } from "@/lib/utils";

export type CommentPlatform = "facebook" | "instagram" | "threads" | "youtube";
export type LockedCommentPlatform = "facebook" | "instagram" | "youtube";

export interface CommentManagerPageProps {
  lockedPlatform?: LockedCommentPlatform;
}

interface PlatformOption {
  id: CommentPlatform;
  colorPreset: "sky" | "rose" | "violet";
  /** When true, clicking this platform navigates away instead of loading inline content */
  externalPath?: string;
}

const THREADS_COMMENTS_PATH = "/messaging/thread?tab=replies";

const PLATFORMS: PlatformOption[] = [
  { id: "facebook", colorPreset: "sky" },
  { id: "instagram", colorPreset: "rose" },
  // Threads replies live on the dedicated Threads page; deep-link straight to the Replies tab.
  { id: "threads", colorPreset: "violet", externalPath: THREADS_COMMENTS_PATH },
  // GradientRingCard has no red preset; rose is the nearest, and adding one is not this tile's job.
  { id: "youtube", colorPreset: "rose" },
];

function getCommentPlatformLabel(
  platform: CommentPlatform,
  t: (key: string, fallback: string) => string,
): string {
  switch (platform) {
    case "facebook":
      return t("platform.facebook", "Facebook");
    case "instagram":
      return t("platform.instagram", "Instagram");
    case "threads":
      return t("platform.threads", "Threads");
    case "youtube":
      return t("platform.youtube", "YouTube");
  }
}

export default function CommentManagerPage({ lockedPlatform }: CommentManagerPageProps = {}) {
  const { t } = useTranslation("automation");
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { flags, isLoading: flagsLoading } = useFeatureFlags();
  useSocialAccounts();

  // The YouTube and Threads tiles are flag-gated so disabled destinations never appear in the switcher.
  const platforms = PLATFORMS.filter(
    (p) => (p.id !== "youtube" || flags.youtubeComments) && (p.id !== "threads" || flags.msgThreads),
  );

  const platformParam = searchParams.get("platform") as CommentPlatform;
  const platform: CommentPlatform = lockedPlatform
    ? lockedPlatform
    : platforms.some((p) => p.id === platformParam)
      ? platformParam
      : "facebook";

  const selectedPlatformMeta = PLATFORMS.find((p) => p.id === platform) || PLATFORMS[0];
  const platformLabel = getCommentPlatformLabel(platform, t);

  const handlePlatformChange = (p: PlatformOption) => {
    if (lockedPlatform) return;
    if (p.externalPath) {
      navigate(p.externalPath);
      return;
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("platform", p.id);
      return next;
    }, { replace: true });
  };

  if (flagsLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("common:loading", "Loading...")}
        </p>
      </div>
    );
  }

  if (!flagsLoading && (!flags.commentManager || (lockedPlatform === "youtube" && !flags.youtubeComments))) {
    return <Navigate to="/dashboard" replace />;
  }

  if (platform === "threads") {
    return <Navigate to={THREADS_COMMENTS_PATH} replace />;
  }

  return (
    <>
      <div className="w-full space-y-6 pb-12">
        {lockedPlatform ? (
          <Reveal>
            <div className="flex items-center gap-3 pt-1">
              <div className="h-12 w-12 rounded-xl border border-border bg-card flex items-center justify-center shrink-0">
                <PlatformIcon platform={lockedPlatform} size="lg" />
              </div>
              <div>
                <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-foreground">
                  {t("comments.platformTitle", "{{platform}} Comments", { platform: platformLabel })}
                </h1>
                <p className="text-sm text-muted-foreground mt-0.5">
                  {t("header.commentsManager", "Comments Manager")}
                </p>
              </div>
            </div>
          </Reveal>
        ) : (
          /* Animated Gliding Title & 3D Social Media Channels */
          <Reveal>
            <div className="flex flex-col items-center justify-center space-y-4 pt-1 pb-2">
              {/* Animated Title Track moving across the width of the social media section */}
              <div className="w-full max-w-3xl mx-auto overflow-hidden relative py-3 select-none">
                <motion.div
                  className="flex items-center justify-center whitespace-nowrap"
                  initial={{ x: "-15%" }}
                  animate={{ x: ["-15%", "15%", "-15%"] }}
                  transition={{
                    duration: 6,
                    repeat: Infinity,
                    ease: "easeInOut",
                  }}
                >
                  <h1 className="text-lg sm:text-3xl md:text-4xl lg:text-5xl font-black uppercase tracking-[0.2em] sm:tracking-[0.48em] md:tracking-[0.6em] drop-shadow-sm text-center text-foreground">
                    {t("header.commentsManager", "Comments Manager")}
                  </h1>
                </motion.div>
              </div>

              <div
                className="flex items-center justify-center gap-6 sm:gap-8 md:gap-10 lg:gap-12 px-4 py-3 sm:py-4 flex-wrap bg-transparent"
                role="tablist"
                aria-label={t("comments.channelsAria", "Comment Channels")}
              >
                {platforms.map((p) => {
                  const isSelected = platform === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      onClick={() => handlePlatformChange(p)}
                      className="flex flex-col items-center gap-2 flex-shrink-0 transition-all duration-300 cursor-pointer group focus:outline-none"
                    >
                      <div
                        className={cn(
                          "relative w-20 h-20 sm:w-24 sm:h-24 md:w-28 md:h-28 rounded-2xl sm:rounded-3xl flex items-center justify-center border transition-all duration-300 overflow-visible",
                          // 3D glass specular highlight
                          "before:absolute before:inset-x-0 before:top-0 before:h-1/2 before:rounded-t-2xl sm:before:rounded-t-3xl before:pointer-events-none",
                          isSelected
                            ? "border-primary ring-4 ring-primary/40 shadow-[0_20px_40px_-8px_rgba(var(--primary-rgb,59,130,246),0.5),0_8px_16px_-4px_rgba(0,0,0,0.35),inset_0_2px_3px_rgba(255,255,255,0.9),inset_0_-3px_6px_rgba(0,0,0,0.25)] -translate-y-1.5 scale-105 bg-primary/25"
                            : "bg-card border-border/70 shadow-[0_12px_28px_-6px_rgba(0,0,0,0.35),0_4px_10px_-2px_rgba(0,0,0,0.2),inset_0_1.5px_2px_rgba(255,255,255,0.7),inset_0_-2px_4px_rgba(0,0,0,0.2)] hover:border-primary/60 hover:shadow-[0_18px_36px_-8px_rgba(0,0,0,0.5),inset_0_2px_3px_rgba(255,255,255,0.9)] hover:-translate-y-1.5 hover:scale-105"
                        )}
                      >
                        <PlatformIcon
                          platform={p.id}
                          size="2xl"
                          className="drop-shadow-[0_8px_10px_rgba(0,0,0,0.3)] transition-transform duration-300 group-hover:scale-110"
                        />
                        {/* External link indicator for Threads */}
                        {p.externalPath && (
                          <div className="absolute -top-2 -end-2 w-5 h-5 rounded-full bg-muted border border-border/60 flex items-center justify-center shadow-sm">
                            <ExternalLink className="w-2.5 h-2.5 text-muted-foreground" />
                          </div>
                        )}
                        {isSelected && !p.externalPath && (
                          <div className="absolute -top-2 -end-2 w-6 h-6 sm:w-7 sm:h-7 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-lg ring-2 ring-background animate-in zoom-in-50 duration-200">
                            <CheckCircle2 className="w-4 h-4 sm:w-4.5 sm:h-4.5" />
                          </div>
                        )}
                      </div>

                      <div className="text-center">
                        <span
                          className={cn(
                            "block text-xs sm:text-sm font-bold tracking-tight transition-colors",
                            isSelected
                              ? "text-foreground font-extrabold"
                              : "text-muted-foreground group-hover:text-foreground"
                          )}
                        >
                          {getCommentPlatformLabel(p.id, t)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </Reveal>
        )}

        <GradientDivider tone="emerald" />

        {/* Platform Comment Feed Panel */}
        <Reveal delay={60}>
          <GradientRingCard
            variant={selectedPlatformMeta.colorPreset}
            padded={false}
            hoverLift={false}
            ringIntensity="subtle"
            innerClassName="p-4 md:p-6"
          >
            <AutomationHandlerCard platform={platform} surface="comments" />
            <CommentManagerPanel key={platform} platform={platform} />
          </GradientRingCard>
        </Reveal>
      </div>
    </>
  );
}
