import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bot,
  CalendarClock,
  CheckCircle2,
  Inbox,
  Link2,
  Megaphone,
  MessageCircle,
  MessageSquare,
  MonitorPlay,
  Plus,
  Scale,
  Send,
  Settings,
  ShoppingBag,
  TrendingUp,
  UserCheck,
} from "lucide-react";
import NotFound from "@/pages/NotFound";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AutomationHandlerCard } from "@/components/messaging/AutomationHandlerCard";
import {
  InstagramConnectDialog,
  type InstagramFlow,
} from "@/components/profiles/InstagramConnectDialog";
import { InstagramSelectionDialog } from "@/components/profiles/InstagramSelectionDialog";
import { PageSelectionDialog } from "@/components/profiles/PageSelectionDialog";
import {
  YouTubeConnectMethodDialog,
  requestYouTubeConnection,
} from "@/components/profiles/YouTubeConnectMethodDialog";
import { useBrandScopedAccounts, useEnsureBrandProfileId } from "@/hooks/useBrandProfile";
import { useFeatureFlags, type FeatureFlags } from "@/hooks/useFeatureFlags";
import { usePostsWithResults } from "@/hooks/usePosts";
import { useProfileOAuth } from "@/hooks/useProfileOAuth";
import { useConnectorWorkspace } from "@/features/connectors";
import { MEDIA_REQUIRED_PLATFORMS, platformCharLimits } from "@/lib/platformConstants";
import { PLATFORM_TOKEN_INFO } from "@/lib/tokenExpiryConstants";
import { useToast } from "@/hooks/use-toast";
import { BrandScopeStatus } from "@/pages/platforms/BrandScopeStatus";
import { PlatformAccountRow } from "@/pages/platforms/PlatformAccountRow";
import {
  computePlatformOverviewStats,
  getPlatformSharedLinks,
  isRailPlatform,
  type PlatformSharedLinkKind,
} from "@/pages/platforms/platformOverviewModel";
import type { RailPlatform } from "@/components/layout/navTree";

const HANDLER_PLATFORM_FLAG: Partial<Record<RailPlatform, keyof FeatureFlags>> = {
  facebook: "msgFacebook",
  instagram: "msgInstagram",
  threads: "msgThreads",
  youtube: "youtubeComments",
  whatsapp: "msgWhatsapp",
};

function sharedLinkIcon(kind: PlatformSharedLinkKind) {
  switch (kind) {
    case "inbox":
      return Inbox;
    case "comments":
    case "mentions":
      return MessageCircle;
    case "agent":
      return Bot;
    case "analytics":
      return BarChart3;
    case "youtubeChannel":
      return MonitorPlay;
    case "youtubeBenchmark":
      return Scale;
    case "adManager":
      return Megaphone;
    case "adAnalytics":
      return TrendingUp;
    case "leadsCrm":
      return UserCheck;
    case "whatsappBusiness":
      return MessageSquare;
    case "whatsappShop":
      return ShoppingBag;
  }
}

export default function PlatformOverviewPage() {
  const { platform: rawPlatform } = useParams<{ platform: string }>();
  const { t } = useTranslation("nav");
  const { toast } = useToast();
  const { flags, isLoading: flagsLoading } = useFeatureFlags();
  const {
    accounts: brandAccounts,
    allAccounts,
    profiles,
    activeProfile,
    activeProfileId,
    isError: brandError,
    isResolved: brandResolved,
    accountsLoading,
    accountsError,
    refetchProfiles,
    refetchAccounts,
  } = useBrandScopedAccounts();
  const {
    data: postsWithResults = [],
    isLoading: postsLoading,
    isError: postsError = false,
  } = usePostsWithResults();
  const youtubeWorkspace = useConnectorWorkspace(null);

  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [pageSearchQuery, setPageSearchQuery] = useState("");
  const [youtubeConnectProfileId, setYoutubeConnectProfileId] = useState<string | null>(null);

  const onProfileError = useCallback(
    (error: unknown) => {
      toast({
        title: t("common:error", "Error"),
        description:
          error instanceof Error
            ? error.message
            : t("platforms.connectError", "Could not prepare brand profile."),
        variant: "destructive",
      });
    },
    [toast, t],
  );
  const { resolveProfileId, isResolving: isResolvingProfile } = useEnsureBrandProfileId(
    activeProfileId,
    brandResolved,
    onProfileError,
  );

  const {
    connectingPlatform,
    pageSelectionData,
    selectingPage,
    handleConnectPlatform,
    handleReconnectPlatform,
    handleSelectPage,
    handleSelectStandaloneInstagram,
    instagramFlowRequest,
    selectInstagramFlow,
    clearInstagramFlowRequest,
    clearPageSelection,
    igSelectionData,
    selectingIg,
    connectedIgIds,
    handleSelectIgAccount,
    clearIgSelection,
  } = useProfileOAuth();

  const platform = isRailPlatform(rawPlatform) ? rawPlatform : null;
  const scopeError = brandError || accountsError;
  const scopeReady = brandResolved && !accountsLoading && !accountsError;
  const postsReady = scopeReady && !postsLoading && !postsError;

  const platformAccounts = useMemo(
    () => (platform && scopeReady ? brandAccounts.filter((account) => account.platform === platform) : []),
    [brandAccounts, platform, scopeReady],
  );

  const otherBrandPlatformAccountIds = useMemo(() => {
    if (!platform || !scopeReady) return new Set<string>();
    const currentBrandIds = new Set(platformAccounts.map((account) => account.id));
    return new Set(
      allAccounts
        .filter((account) => account.platform === platform && !currentBrandIds.has(account.id))
        .map((account) => account.id),
    );
  }, [allAccounts, platform, platformAccounts, scopeReady]);

  const allActiveAccountIds = useMemo(
    () => (scopeReady ? new Set(allAccounts.map((account) => account.id)) : undefined),
    [allAccounts, scopeReady],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(intervalId);
  }, []);

  const stats = useMemo(
    () =>
      platform
        ? computePlatformOverviewStats(
            platform,
            platformAccounts,
            postsReady ? postsWithResults : [],
            profiles.length,
            nowMs,
            otherBrandPlatformAccountIds,
            allActiveAccountIds,
          )
        : null,
    [
      platform,
      platformAccounts,
      postsReady,
      postsWithResults,
      profiles.length,
      nowMs,
      otherBrandPlatformAccountIds,
      allActiveAccountIds,
    ],
  );

  const sharedLinks = useMemo(
    () => (platform ? getPlatformSharedLinks(platform, flags) : []),
    [platform, flags],
  );

  if (!platform || !stats) {
    return <NotFound />;
  }

  const platformName = getPlatformName(platform);
  const tokenSpec = PLATFORM_TOKEN_INFO[platform];
  const charLimit = platformCharLimits[platform];
  const requiresMedia = MEDIA_REQUIRED_PLATFORMS.includes(platform);
  const whatsappSetupHref = flags.msgWhatsapp ? "/messaging/whatsapp/setup" : "/profiles";
  const actionsDisabled =
    !scopeReady ||
    (platform === "whatsapp" && flagsLoading) ||
    isResolvingProfile ||
    connectingPlatform === platform;
  const handlerFlag = HANDLER_PLATFORM_FLAG[platform];
  const canRenderHandler =
    scopeReady &&
    !flagsLoading &&
    Boolean(handlerFlag && flags[handlerFlag]) &&
    platformAccounts.length > 0;

  const effectiveAccountId =
    selectedAccountId && platformAccounts.some((a) => a.id === selectedAccountId)
      ? selectedAccountId
      : platformAccounts[0]?.id ?? null;

  const linkLabel = (kind: PlatformSharedLinkKind): string => {
    switch (kind) {
      case "inbox":
        return t("platforms.links.inbox", "Open Inbox");
      case "comments":
        return t("platforms.links.comments", "Manage Comments");
      case "mentions":
        return t("sidebar.threadsMentions", "Threads Mentions");
      case "agent":
        return t("sidebar.agentSetup", "Agent Setup");
      case "analytics":
        return t("sidebar.insights", "Insights");
      case "youtubeChannel":
        return t("sidebar.youtubeManagement", "YouTube Channel");
      case "youtubeBenchmark":
        return t("sidebar.youtubeBenchmark", "YouTube Benchmark");
      case "adManager":
        return t("sidebar.adManager", "Ad Manager");
      case "adAnalytics":
        return t("sidebar.adAnalytics", "Ad Analytics");
      case "leadsCrm":
        return t("sidebar.leadsCrm", "Leads CRM");
      case "whatsappBusiness":
        return t("sidebar.whatsappBusiness", "WhatsApp Business");
      case "whatsappShop":
        return t("sidebar.whatsappShop", "WhatsApp Shop");
    }
  };

  const handleRetryScope = () => {
    if (brandError) void refetchProfiles();
    if (accountsError) void refetchAccounts();
  };

  const onConnectClick = async () => {
    if (!scopeReady) return;
    const profileId = await resolveProfileId();
    if (!profileId) return;

    if (platform === "youtube") {
      requestYouTubeConnection(
        import.meta.env.VITE_COMPOSIO_YOUTUBE_ENABLED === "true",
        () => handleConnectPlatform(profileId, "youtube"),
        () => setYoutubeConnectProfileId(profileId),
      );
      return;
    }

    handleConnectPlatform(profileId, platform);
  };

  const onReconnectClick = async (socialAccountId: string, rowProfileId: string | null) => {
    if (!scopeReady) return;
    const profileId = rowProfileId ?? (await resolveProfileId());
    if (!profileId) return;
    handleReconnectPlatform(profileId, platform, socialAccountId);
  };

  const renderConnectAction = (size?: "sm") => {
    if (platform === "whatsapp" && scopeReady && !flagsLoading) {
      return (
        <Button asChild variant={size ? "default" : "outline"} size={size} className="min-h-[44px]">
          <Link to={whatsappSetupHref}>
            <Plus className="h-4 w-4 me-2" aria-hidden="true" />
            {t("common:connect", "Connect")}
          </Link>
        </Button>
      );
    }

    return (
      <Button
        type="button"
        variant={size ? "default" : "outline"}
        size={size}
        onClick={onConnectClick}
        disabled={actionsDisabled}
        className="min-h-[44px]"
      >
        <Plus className="h-4 w-4 me-2" aria-hidden="true" />
        {t("common:connect", "Connect")}
      </Button>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-12 w-12 rounded-xl border border-border bg-card flex items-center justify-center shrink-0">
            <PlatformIcon platform={platform} size="lg" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl md:text-3xl font-bold tracking-tight truncate">
                {platformName}
              </h1>
              {activeProfile && (
                <Badge variant="secondary" className="text-xs">
                  {activeProfile.name}
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              {t("platforms.overviewSubtitle", "Brand-scoped accounts, stats, shared tools, and defaults.")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {renderConnectAction()}

          <Button asChild className="min-h-[44px]">
            <Link to="/post">
              <Send className="h-4 w-4 me-2" aria-hidden="true" />
              {t("common:createPost", "Create Post")}
            </Link>
          </Button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("platforms.stats.connected", "Connected Accounts")}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {scopeReady ? stats.connectedCount : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{activeProfile?.name ?? t("platforms.stats.currentBrand", "Current brand")}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("platforms.stats.attention", "Needs Attention")}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {scopeReady ? stats.attentionCount : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("platforms.stats.tokenOrReauth", "Expired or reauth required")}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("platforms.stats.published", "Published Posts")}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {postsReady ? stats.publishedCount : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              {!postsReady ? (
                <span>
                  {postsError
                    ? t("platforms.stats.unavailable", "Post stats unavailable")
                    : t("platforms.stats.loading", "Loading post stats...")}
                </span>
              ) : stats.failedCount > 0 ? (
                <span>{t("platforms.stats.failedCount", "{{count}} failed", { count: stats.failedCount })}</span>
              ) : (
                <span>{t("platforms.stats.delivered", "Delivered on {{platform}}", { platform: platformName })}</span>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>{t("platforms.stats.scheduled", "Scheduled Posts")}</CardDescription>
            <CardTitle className="text-2xl tabular-nums">
              {postsReady ? stats.scheduledCount : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {postsReady
                  ? t("platforms.stats.queued", "Upcoming queue")
                  : postsError
                    ? t("platforms.stats.unavailable", "Post stats unavailable")
                    : t("platforms.stats.loading", "Loading post stats...")}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Shared tools supported by this platform */}
      {sharedLinks.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t("platforms.toolsTitle", "Platform Tools & Workspaces")}</CardTitle>
            <CardDescription>
              {t("platforms.toolsDesc", "Jump to shared tools pre-filtered for {{platform}}.", { platform: platformName })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap gap-2">
              {sharedLinks.map((item) => {
                const Icon = sharedLinkIcon(item.kind);
                return (
                  <Button key={item.to} variant="outline" asChild className="min-h-[44px] gap-2">
                    <Link to={item.to}>
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{linkLabel(item.kind)}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    </Link>
                  </Button>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Connection & Settings Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">{t("platforms.connectionsTitle", "Connected Accounts & Token State")}</CardTitle>
                <CardDescription>
                  {t("platforms.connectionsDesc", "Accounts in the selected brand and their authorization status.")}
                </CardDescription>
              </div>
              <Button variant="ghost" size="sm" asChild className="min-h-[44px]">
                <Link to="/connection-health">{t("userMenu.health", "Health")}</Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {!scopeReady ? (
              <BrandScopeStatus isError={scopeError} onRetry={handleRetryScope} />
            ) : platformAccounts.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-6 text-center space-y-3">
                <p className="text-sm text-muted-foreground">
                  {t("platforms.emptyBrandAccounts", "No {{platform}} account connected for this brand yet.", { platform: platformName })}
                </p>
                {renderConnectAction("sm")}
              </div>
            ) : (
              platformAccounts.map((account) => (
                <PlatformAccountRow
                  key={account.id}
                  account={account}
                  reconnectHref={
                    platform === "whatsapp"
                      ? flags.msgWhatsapp
                        ? `${whatsappSetupHref}?account=${encodeURIComponent(account.id)}`
                        : "/profiles"
                      : undefined
                  }
                  onReconnect={onReconnectClick}
                  reconnectDisabled={actionsDisabled}
                />
              ))
            )}
          </CardContent>
        </Card>

        <div className="space-y-6">
          {canRenderHandler && (
            <div className="space-y-3">
              {platformAccounts.length > 1 && (
                <div className="flex items-center justify-between gap-3">
                  <span id="handler-account-label" className="text-xs font-medium text-muted-foreground">
                    {t("platforms.handlerAccountLabel", "Account for handler")}
                  </span>
                  <Select value={effectiveAccountId ?? ""} onValueChange={setSelectedAccountId}>
                    <SelectTrigger aria-labelledby="handler-account-label" className="w-56">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {platformAccounts.map((account) => (
                        <SelectItem key={account.id} value={account.id}>
                          {account.platform_username || account.platform_user_id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              <AutomationHandlerCard
                platform={platform as "facebook" | "instagram" | "threads" | "youtube" | "whatsapp"}
                accountId={effectiveAccountId}
                surface={platform === "youtube" ? "comments" : platform === "whatsapp" ? "dms" : "both"}
              />
            </div>
          )}

          <Card>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">{t("platforms.defaultsTitle", "Platform Defaults & Limits")}</CardTitle>
                  <CardDescription>
                    {t("platforms.defaultsDesc", "Publishing constraints and token lifecycle for {{platform}}.", { platform: platformName })}
                  </CardDescription>
                </div>
                <Button variant="ghost" size="sm" asChild className="min-h-[44px]">
                  <Link to="/settings" className="gap-1.5">
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("userMenu.settings", "Settings")}
                  </Link>
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div className="flex items-center justify-between gap-2 py-1 border-b border-border">
                <span className="text-muted-foreground">{t("platforms.defaults.charLimit", "Caption limit")}</span>
                <span className="font-mono font-medium tabular-nums">
                  {charLimit.toLocaleString()}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 py-1 border-b border-border">
                <span className="text-muted-foreground">{t("platforms.defaults.mediaRequirement", "Media requirement")}</span>
                <span className="font-medium">
                  {requiresMedia
                    ? t("platforms.defaults.mediaRequired", "Media required")
                    : t("platforms.defaults.textAllowed", "Text or media")}
                </span>
              </div>
              {tokenSpec && (
                <div className="flex items-center justify-between gap-2 py-1">
                  <span className="text-muted-foreground">{t("platforms.defaults.tokenLifetime", "Token lifetime")}</span>
                  <span className="font-medium">{tokenSpec.accessTokenExpiry}</span>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* OAuth / selection dialogs */}
      <YouTubeConnectMethodDialog
        open={youtubeConnectProfileId !== null}
        onOpenChange={(open) => { if (!open) setYoutubeConnectProfileId(null); }}
        workspaceId={youtubeWorkspace.workspaceId}
        socialProfileId={youtubeConnectProfileId}
        onConnected={() =>
          toast({
            title: t("platforms.youtubeConnected", "YouTube channel connected"),
          })
        }
        onNativeConnect={() => {
          const profileId = youtubeConnectProfileId;
          setYoutubeConnectProfileId(null);
          if (profileId) handleConnectPlatform(profileId, "youtube");
        }}
      />

      <PageSelectionDialog
        open={!!pageSelectionData}
        onOpenChange={(open) => {
          if (!open && !selectingPage) {
            clearPageSelection();
            setPageSearchQuery("");
          }
        }}
        pages={pageSelectionData?.pages || []}
        standaloneInstagram={pageSelectionData?.standaloneInstagram || []}
        pageSearchQuery={pageSearchQuery}
        onPageSearchChange={setPageSearchQuery}
        onSelectPage={handleSelectPage}
        onSelectStandaloneInstagram={handleSelectStandaloneInstagram}
        selectingPage={selectingPage}
        committedSelectionKeys={pageSelectionData?.committedSelectionKeys}
      />

      <InstagramConnectDialog
        open={!!instagramFlowRequest}
        onOpenChange={(open) => { if (!open) clearInstagramFlowRequest(); }}
        disabled={connectingPlatform === "instagram"}
        onSelect={(flow: InstagramFlow) => selectInstagramFlow(flow)}
      />

      <InstagramSelectionDialog
        open={!!igSelectionData}
        onOpenChange={(open) => { if (!open && !selectingIg) clearIgSelection(); }}
        accounts={igSelectionData?.accounts ?? []}
        selectingId={selectingIg}
        connectedIds={connectedIgIds}
        committedSelectionKeys={igSelectionData?.committedSelectionKeys}
        onSelect={handleSelectIgAccount}
        onDone={clearIgSelection}
      />
    </div>
  );
}
