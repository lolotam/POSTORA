import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { usePostsWithResults, Post, PlatformPost } from "@/hooks/usePosts";
import { usePublishing } from "@/contexts/PublishingContext";
import { Platform } from "@/lib/types";
import { format } from "date-fns";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useTranslation } from "react-i18next";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Search, Loader2, Send, Image } from "lucide-react";
import { Reveal, GradientDivider, GradientRingCard, Icon3D } from "@/components/fx";
import { cn } from "@/lib/utils";
import {
  PostFilters,
  HistoryHeader,
  HistoryTable,
  PostDetailsDialog,
  DeletePostDialog,
  BulkDeleteDialog,
  RetryAccountDialog,
  RetryMediaDialog,
} from "@/components/history";
import { PublishingStatusIndicator } from "@/components/history/PublishingStatusIndicator";
import { useHistoryActions } from "@/hooks/useHistoryActions";
import { useHistoryAccounts, type HistoryAccountsCache } from "@/hooks/history/useHistoryAccounts";
import { resolveMediaPreviewUrl } from "@/lib/mediaUrl";
import { orderPostMediaFiles } from "../../supabase/functions/_shared/post-media";
import { filterHistoryPosts, getFailedHistoryPosts } from "@/lib/historyFilters";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertCircle } from "lucide-react";

interface PostWithResults extends Post {
  platformResults: PlatformPost[];
}

// Referentially stable query defaults: a fresh `= []` / `= {}` literal per
// render would defeat React.memo on HistoryTable and every memoized dep that
// takes these values. They reuse the queries' own data types.
type HistoryPosts = NonNullable<ReturnType<typeof usePostsWithResults>["data"]>;
const EMPTY_POSTS: HistoryPosts = [];
const EMPTY_ACCOUNTS_CACHE: HistoryAccountsCache = {};

// The media operations view (its own table, filters and dialog) is only needed
// on the "media" tab, so it is fetched on first switch instead of shipping and
// mounting on every /history visit.
const MediaOperationsHistory = lazyWithRetry(
  () => import("@/components/history/MediaOperationsHistory").then((m) => ({ default: m.MediaOperationsHistory })),
  "MediaOperationsHistory",
);

export default function History() {
  const [search, setSearch] = useState("");
  const [selectedFilter, setSelectedFilter] = useState<"all" | "completed" | "failed" | "pending">("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | "manual" | "api">("all");
  const [platformFilter, setPlatformFilter] = useState<Platform | "all">("all");
  const [currentPage, setCurrentPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(10);
  const [activeTab, setActiveTab] = useState<"posts" | "media">("posts");
  const [detailsPost, setDetailsPost] = useState<PostWithResults | null>(null);
  const [detailsMedia, setDetailsMedia] = useState<Array<{ id: string; url: string; kind: "image" | "video" }>>([]);
  const [detailsMediaLoading, setDetailsMediaLoading] = useState(false);

  const { data: posts = EMPTY_POSTS, isLoading, isFetching, refetch, error } = usePostsWithResults();
  const { publishingPosts } = usePublishing();
  const { toast } = useToast();
  const { t } = useTranslation("history");

  const actions = useHistoryActions();
  const {
    selectAllPosts,
    handleRetryFailed: retryFailedPost,
    openRetryMediaDialog,
    setDeletePost,
    isTikTokMediaError,
    handleBulkRetry: bulkRetryFailed,
    handleBulkDelete: bulkDeletePosts,
  } = actions;

  // Account info for avatars/handles, cached server-state via React Query so
  // remounts reuse one fetch instead of refetching every account per visit.
  const allSocialAccountIds = useMemo(() => {
    const ids = new Set<string>();
    posts.forEach((post) => {
      post.platformResults?.forEach((result) => {
        if (result.social_account_id) {
          ids.add(result.social_account_id);
        }
      });
    });
    return Array.from(ids);
  }, [posts]);

  const {
    data: accountsCache = EMPTY_ACCOUNTS_CACHE,
    error: accountsError,
    isFetching: accountsIsFetching,
    refetch: refetchAccounts,
  } = useHistoryAccounts(allSocialAccountIds);

  // Load media for details dialog using signed URLs (bucket is private)
  useEffect(() => {
    let cancelled = false;

    async function loadDetailsMedia() {
      if (!detailsPost) {
        setDetailsMedia([]);
        return;
      }

      const mediaIds = (detailsPost.media_file_ids || []).filter((id) => typeof id === "string");
      if (mediaIds.length === 0) {
        setDetailsMedia([]);
        return;
      }

      setDetailsMediaLoading(true);
      const { data: mediaRows, error: mediaErr } = await supabase
        .from("media_files")
        .select("id, file_path, file_type, mime_type, storage_bucket")
        .in("id", mediaIds);

      if (cancelled) return;

      if (mediaErr) {
        setDetailsMedia([]);
        setDetailsMediaLoading(false);
        return;
      }

      // CDN delivery URLs are direct; private storage object paths need signing.
      const previews: Array<{ id: string; url: string; kind: "image" | "video" }> = [];
      for (const m of orderPostMediaFiles(mediaIds, mediaRows || [])) {
        const url = await resolveMediaPreviewUrl(m, async (bucket, path) => {
          const { data: signedUrlData, error: signedUrlError } = await supabase.storage
            .from(bucket)
            .createSignedUrl(path, 3600);
          return signedUrlError ? null : signedUrlData?.signedUrl ?? null;
        });
        if (!url) continue;
        
        const mime = (m.mime_type || "").toLowerCase();
        const kind: "image" | "video" = mime.startsWith("video/") || m.file_type === "video" ? "video" : "image";
        previews.push({ id: m.id, url, kind });
      }

      if (!cancelled) {
        setDetailsMedia(previews);
        setDetailsMediaLoading(false);
      }
    }

    loadDetailsMedia();
    return () => { cancelled = true; };
  }, [detailsPost?.id]);

  // Filtering and pagination rerun only when the inputs change.
  const filteredHistory = useMemo(
    () => filterHistoryPosts(posts, { search, status: selectedFilter, source: sourceFilter, platform: platformFilter }),
    [posts, search, selectedFilter, sourceFilter, platformFilter],
  );

  const failedPosts = useMemo(() => getFailedHistoryPosts(posts), [posts]);

  const totalItems = filteredHistory.length;
  const totalPages = Math.ceil(totalItems / itemsPerPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const endIndex = startIndex + itemsPerPage;
  const paginatedHistory = useMemo(
    () => filteredHistory.slice(startIndex, endIndex),
    [filteredHistory, startIndex, endIndex],
  );

  const handleFilterChange = useCallback((filterFn: () => void) => {
    filterFn();
    setCurrentPage(1);
  }, []);

  const handleRefresh = useCallback(() => {
    refetch();
    // Retry the account fetch too when it failed, or the amber
    // "couldn't load account names" alert and missing handles survive every
    // refresh. A succeeded query is left alone: refetch ignores staleTime and
    // would defeat the cache reuse across visits.
    if (accountsError) refetchAccounts();
  }, [refetch, refetchAccounts, accountsError]);

  const exportHistory = useCallback((exportFormat: "csv" | "json") => {
    const exportData = filteredHistory.map((post) => ({
      id: post.id,
      caption: post.caption || "",
      platforms: post.platforms.join(", "),
      status: post.status,
      source: (post as PostWithResults & { source?: string }).source || "manual",
      created_at: post.created_at,
      posted_at: post.posted_at || "",
      scheduled_at: post.scheduled_at || "",
      platform_results: post.platformResults?.map((r) => ({
        platform: r.platform,
        status: r.status,
        url: r.platform_post_url || "",
        error: r.error_message || "",
      })) || [],
    }));

    let content: string;
    let mimeType: string;
    let filename: string;

    if (exportFormat === "json") {
      content = JSON.stringify(exportData, null, 2);
      mimeType = "application/json";
      filename = `post-history-${format(new Date(), "yyyy-MM-dd")}.json`;
    } else {
      const headers = ["ID", "Caption", "Platforms", "Status", "Source", "Created At", "Posted At", "Scheduled At"];
      const csvRows = [headers.join(",")];

      exportData.forEach((post) => {
        const row = [
          post.id,
          `"${post.caption.replace(/"/g, '""')}"`,
          `"${post.platforms}"`,
          post.status,
          post.source,
          post.created_at,
          post.posted_at,
          post.scheduled_at,
        ];
        csvRows.push(row.join(","));
      });

      content = csvRows.join("\n");
      mimeType = "text/csv";
      filename = `post-history-${format(new Date(), "yyyy-MM-dd")}.csv`;
    }

    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    toast({
      title: t("toast.exportComplete", "Export complete"),
      description: t("toast.exportDesc", "History exported as {{format}}.", {
        format: exportFormat.toUpperCase(),
      }),
    });
  }, [filteredHistory, toast, t]);

  const handleSelectAll = useCallback(() => {
    selectAllPosts(paginatedHistory.map((p) => p.id));
  }, [selectAllPosts, paginatedHistory]);

  const handleViewDetails = useCallback(async (p: PostWithResults) => {
    const post = p;
    // Refetch platform_posts to ensure fresh data
    try {
      const { data: freshPlatformPosts } = await supabase
        .from("platform_posts")
        .select("*")
        .eq("post_id", post.id);
      setDetailsPost({
        ...post,
        platformResults: (freshPlatformPosts || []) as PlatformPost[],
      });
    } catch {
      setDetailsPost(post);
    }
  }, []);

  const handleRetryFailed = useCallback(
    (p: PostWithResults) => retryFailedPost(p),
    [retryFailedPost],
  );

  const handleRetryWithMedia = useCallback(
    (p: PostWithResults) => openRetryMediaDialog(p),
    [openRetryMediaDialog],
  );

  const handleDelete = useCallback(
    (p: PostWithResults) => setDeletePost(p),
    [setDeletePost],
  );

  const checkTikTokMediaError = useCallback(
    (p: PostWithResults) => isTikTokMediaError(p),
    [isTikTokMediaError],
  );

  const handleBulkRetry = useCallback(
    () => bulkRetryFailed(failedPosts as PostWithResults[]),
    [bulkRetryFailed, failedPosts],
  );

  const handleBulkDeleteSelected = useCallback(
    () => bulkDeletePosts(posts as PostWithResults[]),
    [bulkDeletePosts, posts],
  );

  return (
    <>
      <div className="space-y-10">
        {/* Live Publishing Status */}
        <PublishingStatusIndicator publishingPosts={publishingPosts} />

        <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as "posts" | "media")} className="w-full">
          <Reveal>
            <TabsList className="flex flex-nowrap h-auto gap-2 bg-transparent p-0 mb-2 overflow-x-auto scrollbar-hide">
              <TabsTrigger
                value="posts"
                className={cn(
                  "group relative gap-2 rounded-xl border border-border/60 bg-card px-4 py-2 transition-all duration-300 hover:-translate-y-0.5 hover:bg-card",
                  "data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:border-transparent",
                )}
              >
                <Send className="w-4 h-4" />
                {t("tabs.postHistory", "Post History")}
              </TabsTrigger>
              <TabsTrigger
                value="media"
                className={cn(
                  "group relative gap-2 rounded-xl border border-border/60 bg-card px-4 py-2 transition-all duration-300 hover:-translate-y-0.5 hover:bg-card",
                  "data-[state=active]:bg-primary data-[state=active]:text-primary-foreground data-[state=active]:border-transparent",
                )}
              >
                <Image className="w-4 h-4" />
                {t("tabs.mediaOperations", "Media Operations")}
              </TabsTrigger>
            </TabsList>
          </Reveal>

          <GradientDivider tone="emerald" className="mb-6" />

          <TabsContent value="posts" className="space-y-8">
            <Reveal>
              <HistoryHeader
              paginatedCount={paginatedHistory.length}
              selectedCount={actions.selectedPosts.size}
              failedCount={failedPosts.length}
              isAllSelected={actions.selectedPosts.size === paginatedHistory.length && paginatedHistory.length > 0}
              bulkRetrying={actions.bulkRetrying}
              bulkRetryProgress={actions.bulkRetryProgress}
              onSelectAll={handleSelectAll}
              onDeselectAll={actions.deselectAllPosts}
              onBulkDelete={() => actions.setBulkDeleteDialogOpen(true)}
              onBulkRetry={handleBulkRetry}
              onExport={exportHistory}
              onRefresh={handleRefresh}
              isRefreshing={(isFetching || accountsIsFetching) && !isLoading}
              />
            </Reveal>

            <Reveal delay={80}>
              <PostFilters
              search={search}
              onSearchChange={setSearch}
              selectedFilter={selectedFilter}
              onFilterChange={(f) => handleFilterChange(() => setSelectedFilter(f))}
              sourceFilter={sourceFilter}
              onSourceFilterChange={(f) => handleFilterChange(() => setSourceFilter(f))}
              platformFilter={platformFilter}
              onPlatformFilterChange={(p) => handleFilterChange(() => setPlatformFilter(p))}
              itemsPerPage={itemsPerPage}
              onItemsPerPageChange={(count) => {
                setItemsPerPage(count);
                setCurrentPage(1);
              }}
              />
            </Reveal>

            {accountsError && (
              <Alert className="border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>
                  {t("errors.accountInfoFailed", "Couldn't load account names and avatars for these results. Your post history is still shown below.")}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-4">
              {isLoading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
                </div>
              ) : error ? (
                <Reveal delay={120}>
                  <GradientRingCard variant="sky">
                    <div className="flex flex-col items-center text-center py-8">
                      <Icon3D icon={Search} variant="sky" size="lg" />
                      <h3 className="mt-5 text-lg font-semibold">{t("empty.failedToLoad", "Failed to load posts")}</h3>
                      <p className="text-muted-foreground mt-1 max-w-sm">
                        {(error as Error)?.message || t("empty.failedToLoadDesc", "Something went wrong while fetching your post history.")}
                      </p>
                    </div>
                  </GradientRingCard>
                </Reveal>
              ) : filteredHistory.length === 0 ? (
                <Reveal delay={120}>
                  <GradientRingCard variant="sky">
                    <div className="flex flex-col items-center text-center py-8">
                      <Icon3D icon={Search} variant="sky" size="lg" />
                      <h3 className="mt-5 text-lg font-semibold">{t("empty.noPosts", "No posts found")}</h3>
                      <p className="text-muted-foreground mt-1 max-w-sm">
                        {search ? t("empty.noSearchMatch", "Try a different search term.") : t("empty.noPostsDesc", "Your post history will appear here once you start publishing.")}
                      </p>
                    </div>
                  </GradientRingCard>
                </Reveal>
              ) : (
                <>
                  <div className="inline-flex items-center gap-2 text-xs text-muted-foreground rounded-full border border-border/60 bg-card px-3 py-1">
                    {t("pagination.showing", "Showing {{start}}-{{end}} of {{total}} posts", {
                      start: startIndex + 1,
                      end: Math.min(endIndex, totalItems),
                      total: totalItems,
                    })}
                  </div>

                  <Reveal delay={120}>
                    <GradientRingCard variant="emerald" padded={false} innerClassName="overflow-hidden">
                      <HistoryTable
                        posts={paginatedHistory as PostWithResults[]}
                        selectedPosts={actions.selectedPosts}
                        retryingPostId={actions.retryingPostId}
                        accountsCache={accountsCache}
                        isRefetching={isFetching && !isLoading}
                        onToggleSelection={actions.togglePostSelection}
                        onSelectAll={handleSelectAll}
                        onDeselectAll={actions.deselectAllPosts}
                        onViewDetails={handleViewDetails}
                        onRetryFailed={handleRetryFailed}
                        onRetryWithMedia={handleRetryWithMedia}
                        onDelete={handleDelete}
                        isTikTokMediaError={checkTikTokMediaError}
                      />
                    </GradientRingCard>
                  </Reveal>

                  {totalPages > 1 && (
                    <Pagination className="mt-6">
                      <PaginationContent>
                        <PaginationItem>
                          <PaginationPrevious
                            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                            className={currentPage === 1 ? "pointer-events-none opacity-50" : "cursor-pointer"}
                          />
                        </PaginationItem>

                        {Array.from({ length: totalPages }, (_, i) => i + 1)
                          .filter((page) => {
                            if (page === 1 || page === totalPages) return true;
                            if (Math.abs(page - currentPage) <= 1) return true;
                            return false;
                          })
                          .map((page, index, array) => {
                            const prevPage = array[index - 1];
                            const showEllipsis = prevPage && page - prevPage > 1;

                            return (
                              <span key={page} className="flex items-center">
                                {showEllipsis && (
                                  <PaginationItem>
                                    <span className="px-3 text-muted-foreground">...</span>
                                  </PaginationItem>
                                )}
                                <PaginationItem>
                                  <PaginationLink
                                    onClick={() => setCurrentPage(page)}
                                    isActive={currentPage === page}
                                    className="cursor-pointer"
                                  >
                                    {page}
                                  </PaginationLink>
                                </PaginationItem>
                              </span>
                            );
                          })}

                        <PaginationItem>
                          <PaginationNext
                            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                            className={currentPage === totalPages ? "pointer-events-none opacity-50" : "cursor-pointer"}
                          />
                        </PaginationItem>
                      </PaginationContent>
                    </Pagination>
                  )}
                </>
              )}
            </div>
          </TabsContent>

          <TabsContent value="media">
            <Reveal>
              {activeTab === "media" && (
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center py-16">
                      <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
                    </div>
                  }
                >
                  <MediaOperationsHistory />
                </Suspense>
              )}
            </Reveal>
          </TabsContent>
        </Tabs>
      </div>

      {/* Dialogs — mounted only while open, so none of their hooks or
          realtime subscriptions run on a plain /history visit */}
      {detailsPost && (
        <PostDetailsDialog
          post={detailsPost}
          onClose={() => setDetailsPost(null)}
          media={detailsMedia}
          mediaLoading={detailsMediaLoading}
          accountsCache={accountsCache}
          onRetrySinglePlatform={actions.handleRetrySinglePlatform}
          retryingPostId={actions.retryingPostId}
          onDeletePlatformPost={actions.handleDeletePlatformPost}
        />
      )}

      {actions.deletePost && (
        <DeletePostDialog
          open
          onClose={() => actions.setDeletePost(null)}
          onConfirm={actions.handleDeletePost}
          isDeleting={actions.isDeleting}
        />
      )}

      {actions.bulkDeleteDialogOpen && (
        <BulkDeleteDialog
          open
          onClose={() => actions.setBulkDeleteDialogOpen(false)}
          onConfirm={handleBulkDeleteSelected}
          isDeleting={actions.isBulkDeleting}
          count={actions.selectedPosts.size}
        />
      )}

      {actions.retryDialogPost && (
        <RetryAccountDialog
          post={actions.retryDialogPost}
          onClose={() => actions.setRetryDialogPost(null)}
          selectedAccountIds={actions.retrySelectedAccountIds}
          onToggleAccount={actions.toggleRetryAccountSelection}
          onRetry={actions.handleRetryWithAccounts}
          isLoading={actions.retryLoading}
          accountsCache={accountsCache}
        />
      )}

      {actions.retryMediaDialogPost && (
        <RetryMediaDialog
          post={actions.retryMediaDialogPost}
          onClose={() => actions.setRetryMediaDialogPost(null)}
          mediaFiles={actions.retryMediaFiles}
          onMediaChange={actions.setRetryMediaFiles}
          onRetry={actions.handleRetryWithNewMedia}
          isUploading={actions.retryMediaUploading}
        />
      )}
    </>
  );
}
