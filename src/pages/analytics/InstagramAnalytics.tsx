import { compareBrandMetric, matchesMediaTypeFilter } from "@/lib/brandMetrics";
import { useState, useMemo, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Camera, History, Loader2, SearchCheck, TrendingUp, Target } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { InstagramSelectionDialog } from "@/components/profiles/InstagramSelectionDialog";
import { PageSelectionDialog } from "@/components/profiles/PageSelectionDialog";
import { BrandSearchBar } from "@/components/brand-intelligence/BrandSearchBar";
import { ProfileCard } from "@/components/brand-intelligence/ProfileCard";
import { FilterToolbar } from "@/components/brand-intelligence/FilterToolbar";
import { PostsGrid } from "@/components/brand-intelligence/PostsGrid";
import { PostDetailDrawer } from "@/components/brand-intelligence/PostDetailDrawer";
import { ScrapeHistory } from "@/components/brand-intelligence/ScrapeHistory";
import { useBrandScrape } from "@/hooks/useBrandScrape";
import { useBrandProfile } from "@/hooks/useBrandProfile";
import { useProfileOAuth } from "@/hooks/useProfileOAuth";
import { useSocialAccounts } from "@/hooks/useSocialAccounts";
import type { BrandPost, BrandScrapeFilters } from "@/types/brand-intelligence";
import { Icon3D, GradientHeading, GradientRingCard, GradientDivider, Reveal } from "@/components/fx";
import { InstagramPerformanceScreen } from "@/features/instagram-insights";
import { CompetitorTrackingScreen, TrackCompetitorControl } from "@/features/competitor-tracking";

const DEFAULT_FILTERS: BrandScrapeFilters = {
  sortBy: "engagement",
  mediaType: "all",
  period: "all",
  minEngagement: 0,
};

const EXAMPLE_BRANDS = ["@nike", "@cocacola", "@redbull", "@apple"];

const VALID_TABS = ["performance", "analyze", "competitors"] as const;
export type InstagramAnalyticsTab = (typeof VALID_TABS)[number];

/**
 * Whether a query names a tab of this page.
 *
 * An unknown tab is not an error: the page falls back to its default
 * tab and rewrites the query, so a stale bookmark still lands on a
 * working page.
 */
function isAnalyticsTab(value: string | null): value is InstagramAnalyticsTab {
  return value !== null && (VALID_TABS as readonly string[]).includes(value);
}

export type InstagramAnalyticsProps = {
  defaultTab?: InstagramAnalyticsTab;
};

export default function InstagramAnalytics({ defaultTab = "performance" }: InstagramAnalyticsProps) {
  const { t } = useTranslation("analytics");
  const navigate = useNavigate();
  const { session } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  /**
   * THE URL IS THE STATE OF THIS PAGE.
   *
   * The active tab is read from the query every render instead of
   * being copied into local state. A tab the owner clicks, a history
   * entry the owner walks back to and a query the owner edits all
   * reconcile the same way, because there is only one place the tab
   * lives (spec §2).
   */
  const tabParam = searchParams.get("tab");
  const activeTab: InstagramAnalyticsTab = isAnalyticsTab(tabParam) ? tabParam : defaultTab;

  /**
   * A missing or unknown tab is normalised in place.
   *
   * The rewrite REPLACES the history entry: it is the same page, and
   * the owner should be able to go back to wherever they came from.
   */
  useEffect(() => {
    if (tabParam === activeTab) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", activeTab);
    setSearchParams(next, { replace: true });
  }, [activeTab, tabParam, searchParams, setSearchParams]);

  /**
   * Choosing a tab is a navigation.
   *
   * It PUSHES a history entry, so the browser's back button walks
   * through the tabs the owner visited instead of leaving the page.
   */
  const selectTab = (tab: InstagramAnalyticsTab) => {
    if (tab === activeTab) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", tab);
    setSearchParams(next);
  };

  const [filters, setFilters] = useState<BrandScrapeFilters>(DEFAULT_FILTERS);
  const [selectedPost, setSelectedPost] = useState<BrandPost | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const queryClient = useQueryClient();
  const { profile, profileSource, posts, totalPosts, hasMore, isLoading, isLoadingMore, error, loadMoreError, warning, reconnectRequired, pageLinkRequired, search, loadMore, loadFromSession } = useBrandScrape(session?.user.id);
  const {
    handleFacebookConnect,
    pageSelectionData,
    selectingPage,
    handleSelectPage,
    handleSelectStandaloneInstagram,
    clearPageSelection,
    igSelectionData,
    selectingIg,
    connectedIgIds,
    handleSelectIgAccount,
    clearIgSelection,
  } = useProfileOAuth();
  const { activeProfileId, profiles: socialProfiles } = useBrandProfile();
  const { data: socialAccounts = [] } = useSocialAccounts();
  const [linkingFacebookPage, setLinkingFacebookPage] = useState(false);
  const [pageSearchQuery, setPageSearchQuery] = useState("");

  /**
   * The profile the new Facebook Page link belongs to.
   *
   * The link has to land next to the Instagram account the owner already
   * works with, so the brand the owner is in wins: the owner is working in
   * that brand, and the link belongs there. Only an account that is really
   * connected counts, so an account that needs a reconnect never decides
   * where the link lands. The first eligible account of the owner is the
   * fallback, and it is never the FIRST account of the list by accident.
   */
  const targetSocialProfileId = useMemo(() => {
    const eligible = (socialAccounts ?? []).filter(
      (account) =>
        account.platform === "instagram" &&
        account.is_active &&
        !account.needs_reauth,
    );
    const inActiveBrand = eligible.find(
      (account) => account.social_profile_id && account.social_profile_id === activeProfileId,
    );
    if (inActiveBrand?.social_profile_id) return inActiveBrand.social_profile_id;
    const directLogin = eligible.find(
      (account) => account.ig_auth_type === "business_login" && account.social_profile_id,
    );
    if (directLogin?.social_profile_id) return directLogin.social_profile_id;
    return activeProfileId ?? socialProfiles[0]?.id ?? "";
  }, [socialAccounts, socialProfiles, activeProfileId]);

  /**
   * The search is asked again after a selection.
   *
   * The refusal of the search was the state of the account BEFORE the link.
   * The link changed it, so the answer has to be asked again instead of
   * showing the cached refusal.
   */
  const refreshAfterSelection = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["brand-scrape"] });
  }, [queryClient]);

  const onSelectPage = useCallback(
    async (pageId: string, selectionKey?: string) => {
      await handleSelectPage(pageId, selectionKey);
      refreshAfterSelection();
    },
    [handleSelectPage, refreshAfterSelection],
  );

  const onSelectStandaloneInstagram = useCallback(
    async (igAccount: Parameters<typeof handleSelectStandaloneInstagram>[0]) => {
      await handleSelectStandaloneInstagram(igAccount);
      refreshAfterSelection();
    },
    [handleSelectStandaloneInstagram, refreshAfterSelection],
  );

  const onSelectIgAccount = useCallback(
    async (igUserId: string, selectionKey?: string) => {
      await handleSelectIgAccount(igUserId, selectionKey);
      refreshAfterSelection();
    },
    [handleSelectIgAccount, refreshAfterSelection],
  );

  /**
   * The official Meta competitor data reads through `business_discovery`,
   * which a direct Instagram login cannot reach: it needs a Facebook Page
   * link. This starts that flow and brings the owner back to this tab.
   */
  const startFacebookPageLink = async () => {
    if (!targetSocialProfileId) {
      navigate("/profiles");
      return;
    }
    setLinkingFacebookPage(true);
    try {
      await handleFacebookConnect("instagram", targetSocialProfileId, {
        returnTo: `${window.location.origin}/analytics/instagram?tab=analyze`,
      });
    } catch (linkError) {
      setLinkingFacebookPage(false);
      console.error("Facebook Page link failed:", linkError);
    }
  };

  const { data: contentPostIds = new Set<string>() } = useQuery({
    queryKey: ["bi-content-post-ids", session?.user?.id],
    queryFn: async () => {
      if (!session?.user?.id) return new Set<string>();
      const { data } = await supabase.from("bi_post_content").select("post_id").eq("user_id", session.user.id);
      return new Set((data || []).map((d: { post_id: string }) => d.post_id));
    },
    enabled: !!session?.user?.id,
  });

  const handleSearch = (username: string) => search(username, "instagram");

  const handlePostClick = (post: BrandPost) => {
    if (post.mediaType === "VIDEO" || post.mediaType === "REEL") {
      navigate(`/brand-intelligence/post/${post.id}`, { state: { post, platform: "instagram", username: profile?.username } });
    } else {
      setSelectedPost(post);
    }
  };

  const filteredPosts = useMemo(() => {
    let result = [...posts];
    result = result.filter((p) => matchesMediaTypeFilter(p, filters.mediaType));
    if (filters.period !== "all") {
      const now = Date.now();
      const ms: Record<string, number> = { "30d": 30 * 86400000, "3m": 90 * 86400000, "6m": 180 * 86400000, "1y": 365 * 86400000 };
      result = result.filter((p) => new Date(p.timestamp).getTime() > now - (ms[filters.period] || 0));
    }
    if (filters.minEngagement > 0) result = result.filter((p) => p.engagementScore !== null && p.engagementScore >= filters.minEngagement);
    const sorters: Record<string, (a: BrandPost, b: BrandPost) => number> = {
      engagement: (a, b) => compareBrandMetric(a, b, "engagementScore"),
      likes: (a, b) => compareBrandMetric(a, b, "likesCount"),
      comments: (a, b) => compareBrandMetric(a, b, "commentsCount"),
      views: (a, b) => compareBrandMetric(a, b, "videoViewCount"),
      shares: (a, b) => compareBrandMetric(a, b, "sharesCount"),
      saves: (a, b) => compareBrandMetric(a, b, "savesCount"),
      newest: (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
      oldest: (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    };
    result.sort(sorters[filters.sortBy] || sorters.engagement);
    return result;
  }, [posts, filters]);

  const maxEngagement = useMemo(() => Math.max(...posts.flatMap((p) => p.engagementScore === null ? [] : [p.engagementScore]), 0), [posts]);
  const hasResults = profile !== null;

  return (
    <>
      <div className="w-full space-y-6">
        <Reveal>
          <div className="group flex items-center gap-4">
            <Icon3D icon={Camera} variant="rose" size="md" />
            <div className="flex-1 min-w-0">
              <GradientHeading preset="amber-rose-violet" size="lg" as="h1">
                {t("header.instagram", "Instagram Analytics")}
              </GradientHeading>
              <p className="text-sm text-muted-foreground mt-1">
                {activeTab === "performance"
                  ? t("header.instagramPerformanceSubtitle", "Track owned account performance, daily insights & outlier reach")
                  : activeTab === "competitors"
                    ? t("competitors.tabHint", "Track Instagram competitors and compare their public history")
                    : t("header.instagramSubtitle", "Analyze Instagram brands & top performing content")}
              </p>
            </div>
          </div>
        </Reveal>

        {/*
          The switcher hugs its content on a wide screen and takes the
          full width on a narrow one, so the third tab wraps instead of
          pushing the page sideways.
        */}
        <div className="flex items-center gap-2 p-1 bg-muted/40 rounded-xl border border-border/60 w-full sm:w-fit flex-wrap">
          <Button
            type="button"
            size="sm"
            variant={activeTab === "performance" ? "secondary" : "ghost"}
            onClick={() => selectTab("performance")}
            className={`gap-2 text-xs font-medium rounded-lg h-8 px-3.5 transition-all ${
              activeTab === "performance" ? "bg-background shadow-xs text-foreground font-semibold" : "text-muted-foreground"
            }`}
          >
            <TrendingUp className="h-3.5 w-3.5 text-rose-500" />
            <span>{t("instagram.tabPerformance", "Performance & Insights")}</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant={activeTab === "analyze" ? "secondary" : "ghost"}
            onClick={() => selectTab("analyze")}
            className={`gap-2 text-xs font-medium rounded-lg h-8 px-3.5 transition-all ${
              activeTab === "analyze" ? "bg-background shadow-xs text-foreground font-semibold" : "text-muted-foreground"
            }`}
          >
            <SearchCheck className="h-3.5 w-3.5 text-amber-500" />
            <span>{t("instagram.tabCompetitors", "Brand & Competitors")}</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant={activeTab === "competitors" ? "secondary" : "ghost"}
            onClick={() => selectTab("competitors")}
            className={`gap-2 text-xs font-medium rounded-lg h-8 px-3.5 transition-all ${
              activeTab === "competitors" ? "bg-background shadow-xs text-foreground font-semibold" : "text-muted-foreground"
            }`}
          >
            <Target className="h-3.5 w-3.5 text-violet-500" />
            <span>{t("competitors.tab", "Tracked competitors")}</span>
          </Button>
        </div>

        <GradientDivider tone="rose" />

        {activeTab === "performance" ? (
          <Reveal delay={60}>
            <InstagramPerformanceScreen />
          </Reveal>
        ) : activeTab === "competitors" ? (
          <Reveal delay={60}>
            <CompetitorTrackingScreen />
          </Reveal>
        ) : (
          <>
            <Reveal delay={80}>
              <GradientRingCard variant="rose" padded={false} hoverLift={false} ringIntensity="subtle" innerClassName="p-4 md:p-5">
                <div className="flex justify-end mb-3">
                  <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
                    <DialogTrigger asChild>
                      <Button type="button" variant="outline" size="sm" className="gap-2">
                        <History className="h-4 w-4" />
                        {t("brand.history", "History")}
                      </Button>
                    </DialogTrigger>
                    <DialogContent className="max-w-4xl max-h-[85dvh] overflow-y-auto">
                      <DialogHeader className="text-start sm:text-start">
                        <DialogTitle>{t("history.savedAnalyses", "Saved analyses")}</DialogTitle>
                        <DialogDescription>{t("history.reuseHint", "Select a saved analysis to view its recorded data without requesting new provider data.")}</DialogDescription>
                      </DialogHeader>
                      <ScrapeHistory platform="instagram" onReuse={(savedProfile, savedPosts) => {
                        loadFromSession(savedProfile, savedPosts);
                        setHistoryOpen(false);
                      }} />
                    </DialogContent>
                  </Dialog>
                </div>
                <BrandSearchBar platform="instagram" onSearch={handleSearch} isLoading={isLoading} />
              </GradientRingCard>
            </Reveal>

            {(error || warning) && (
              <Reveal delay={120}>
                <GradientRingCard variant="rose" padded={false} hoverLift={false} ringIntensity="subtle" innerClassName="p-4">
                  <p className="text-sm text-rose-500">
                    {pageLinkRequired
                      ? t("instagram.competitorPageLinkRequired", "Your Instagram account is connected with Direct Login. Official Meta competitor data needs a Facebook Page link.")
                      : (error || warning)}
                  </p>
                  {pageLinkRequired ? (
                    <Button variant="outline" className="mt-3 gap-2" onClick={startFacebookPageLink} disabled={linkingFacebookPage}>
                      {linkingFacebookPage && <Loader2 className="w-4 h-4" />}
                      {t("actions.connectViaFacebookPage", "Connect via Facebook Page")}
                    </Button>
                  ) : reconnectRequired ? (
                    <Button variant="outline" className="mt-3" onClick={() => navigate("/profiles")}>
                      {t("actions.reconnectInstagram", "Reconnect Instagram")}
                    </Button>
                  ) : null}
                </GradientRingCard>
              </Reveal>
            )}

            {hasResults && (
              <Reveal delay={160}>
                <div className="space-y-4">
                  <ProfileCard
                    profile={profile!}
                    isLoading={isLoading}
                    source={profileSource}
                    actions={<TrackCompetitorControl username={profile!.username} />}
                  />
                  <FilterToolbar filters={filters} onChange={setFilters} maxEngagement={maxEngagement} />
                  <p className="text-sm text-muted-foreground">
                    {t("posts.countOf", "{{filtered}} of {{total}} posts", {
                      filtered: filteredPosts.length,
                      total: totalPosts,
                    })}
                  </p>
                  <PostsGrid posts={filteredPosts} isLoading={isLoading} onPostClick={handlePostClick} contentPostIds={contentPostIds} />
                  {hasMore && (
                    <div className="flex justify-center pt-4">
                      {loadMoreError && <p className="mr-3 self-center text-sm text-destructive">{t("actions.loadMoreFailed", "Could not load more. Try again.")}</p>}
                      <Button variant="outline" onClick={loadMore} disabled={isLoadingMore} className="gap-2 border-rose-500/40 hover:bg-rose-500/10">
                        <Loader2 className="w-4 h-4" />
                        {isLoadingMore ? t("actions.loadingMore", "Loading...") : t("actions.loadMore", "Load More")}
                      </Button>
                    </div>
                  )}
                </div>
              </Reveal>
            )}

            {!hasResults && !isLoading && !error && (
              <Reveal delay={160}>
                <GradientRingCard variant="rose" hoverLift={false} ringIntensity="subtle">
                  <div className="flex flex-col items-center justify-center py-12 text-center">
                    <div className="group mb-5">
                      <Icon3D icon={SearchCheck} variant="rose" size="lg" />
                    </div>
                    <h3 className="text-lg font-semibold mb-1">
                      {t("empty.searchBrand", "Start by searching for a brand")}
                    </h3>
                    <p className="text-sm text-muted-foreground mb-6 max-w-md">
                      {t("empty.searchHintInstagram", "Enter any Instagram username to analyze their top performing content")}
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      {EXAMPLE_BRANDS.map((brand) => (
                        <Button
                          key={brand}
                          variant="outline"
                          size="sm"
                          className="text-xs border-rose-500/40 hover:bg-rose-500/10 transition-transform hover:-translate-y-0.5"
                          onClick={() => handleSearch(brand.replace("@", ""))}
                        >
                          {brand}
                        </Button>
                      ))}
                    </div>
                  </div>
                </GradientRingCard>
              </Reveal>
            )}

            <PostDetailDrawer post={selectedPost} isOpen={!!selectedPost} onClose={() => setSelectedPost(null)} />
          </>
        )}
      </div>

      {/*
        THE OAUTH SELECTION DIALOGS LIVE HERE.

        The Page link leaves this page and comes back to it. The provider
        hands the choice over with a selection id, and the redirect handler
        of the OAuth hook loads it. A dialog that is not rendered has no
        place to show the choice, so the owner would come back to a page
        that waits for a picker nobody can see.
      */}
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
        onSelectPage={onSelectPage}
        onSelectStandaloneInstagram={onSelectStandaloneInstagram}
        selectingPage={selectingPage}
        committedSelectionKeys={pageSelectionData?.committedSelectionKeys}
      />

      <InstagramSelectionDialog
        open={!!igSelectionData}
        onOpenChange={(open) => { if (!open && !selectingIg) clearIgSelection(); }}
        accounts={igSelectionData?.accounts ?? []}
        selectingId={selectingIg}
        connectedIds={connectedIgIds}
        committedSelectionKeys={igSelectionData?.committedSelectionKeys}
        onSelect={onSelectIgAccount}
        onDone={clearIgSelection}
      />
    </>
  );
}
