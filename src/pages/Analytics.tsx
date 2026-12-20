import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getPlatformName } from "@/components/PlatformIcon";
import { Platform } from "@/lib/types";
import { usePostsWithResults } from "@/hooks/usePosts";
import { useSocialAccounts } from "@/hooks/useSocialAccounts";
import { computeAnalyticsSummary } from "@/lib/analyticsSummary";
import {
  AnalyticsHeader,
  AnalyticsStatCards,
  PostsOverTimeChart,
  PlatformPieChart,
  SuccessRateChart,
  PlatformPerformanceChart,
  PlatformSuccessChart,
  StatusDistributionChart,
  PostingActivityChart,
  ConnectedAccountsSummary,
  DeferredChartSlot,
} from "@/components/analytics";
import { AlertCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";

// Referentially stable query defaults: a fresh `= []` literal per render would
// defeat every memoized dep fed from these queries on unrelated re-renders.
// They reuse the queries' own data types.
type AnalyticsPosts = NonNullable<ReturnType<typeof usePostsWithResults>["data"]>;
const EMPTY_POSTS: AnalyticsPosts = [];
type AnalyticsAccounts = NonNullable<ReturnType<typeof useSocialAccounts>["data"]>;
const EMPTY_ACCOUNTS: AnalyticsAccounts = [];

// `computeAnalyticsSummary` derives its rolling window from the Date it is
// handed, so a page left mounted across midnight (or any long stretch) needs a
// coarse clock anchor to hand it a fresh one — without recomputing on every
// unrelated render.
const ANALYTICS_WINDOW_REFRESH_MS = 60_000;

export default function Analytics() {
  const { t } = useTranslation("analytics");
  const [timeRange, setTimeRange] = useState("7");
  const [windowAnchor, setWindowAnchor] = useState<number>(() => Date.now());
  const { data: posts = EMPTY_POSTS, error: postsError } = usePostsWithResults();
  const { data: accounts = EMPTY_ACCOUNTS, error: accountsError } = useSocialAccounts();

  useEffect(() => {
    const refreshWindow = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      setWindowAnchor((prev) => (now - prev >= ANALYTICS_WINDOW_REFRESH_MS ? now : prev));
    };
    const intervalId = window.setInterval(refreshWindow, ANALYTICS_WINDOW_REFRESH_MS);
    document.addEventListener("visibilitychange", refreshWindow);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", refreshWindow);
    };
  }, []);

  // One pure pass over the posts feeds every chart. It reruns only when the
  // data, the range or the rolling window anchor changes — not on unrelated
  // re-renders.
  const summary = useMemo(
    () => computeAnalyticsSummary(posts, parseInt(timeRange, 10), new Date(windowAnchor)),
    [posts, timeRange, windowAnchor],
  );

  const platformData = useMemo(
    () =>
      Object.entries(summary.platformCounts).map(([platform, count]) => ({
        name: getPlatformName(platform as Platform),
        platform,
        value: count,
      })),
    [summary.platformCounts],
  );

  const platformSuccessRates = useMemo(
    () =>
      summary.platformSuccessRates.map((rate) => ({
        ...rate,
        name: getPlatformName(rate.platform as Platform),
      })),
    [summary.platformSuccessRates],
  );

  const statusData = useMemo(
    () =>
      [
        { id: "published", name: t("stats.published", "Published"), value: summary.publishedPosts, color: "hsl(142, 76%, 36%)" },
        { id: "scheduled", name: t("stats.scheduled", "Scheduled"), value: summary.scheduledPosts, color: "hsl(199, 89%, 48%)" },
        { id: "failed", name: t("common:status.failed", "Failed"), value: summary.failedPosts, color: "hsl(0, 72%, 51%)" },
        {
          id: "pending",
          name: t("common:status.pending", "Pending"),
          value: summary.pendingPosts,
          color: "hsl(215, 20%, 55%)",
        },
      ].filter((s) => s.value > 0),
    [t, summary.publishedPosts, summary.scheduledPosts, summary.failedPosts, summary.pendingPosts],
  );

  const getPostCountForPlatform = useCallback(
    (platform: string) => summary.platformCounts[platform] ?? 0,
    [summary.platformCounts],
  );

  return (
    <>
      <div className="space-y-8">
        <AnalyticsHeader timeRange={timeRange} onTimeRangeChange={setTimeRange} />

        {(postsError || accountsError) && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              {t("errors.loadFailed", "Failed to load analytics data. {{details}} Try refreshing the page or re-logging in.", {
                details: `${postsError instanceof Error ? postsError.message : ""}${accountsError instanceof Error ? accountsError.message : ""}`.trim(),
              })}
            </AlertDescription>
          </Alert>
        )}

        <AnalyticsStatCards
          totalPosts={summary.totalPosts}
          publishedPosts={summary.publishedPosts}
          scheduledPosts={summary.scheduledPosts}
          failedPosts={summary.failedPosts}
        />

        {/* Charts Row 1 — eager, above the fold */}
        <div className="grid lg:grid-cols-2 gap-6">
          <PostsOverTimeChart data={summary.postsOverTime} />
          <PlatformPieChart data={platformData} />
        </div>

        {/* Success Rate Over Time & Platform Performance */}
        <div className="grid lg:grid-cols-2 gap-6">
          <DeferredChartSlot staggerIndex={1} title={t("charts.successOverTime", "Success Rate Over Time")}>
            <SuccessRateChart data={summary.postsOverTime} overallSuccessRate={summary.successRate} />
          </DeferredChartSlot>
          <DeferredChartSlot staggerIndex={2} title={t("charts.platformOverTime", "Posts by Platform Over Time")}>
            <PlatformPerformanceChart data={summary.platformPerformanceOverTime} platforms={summary.uniquePlatforms} />
          </DeferredChartSlot>
        </div>

        {/* Platform Success Rates */}
        <DeferredChartSlot staggerIndex={3} title={t("charts.successByPlatform", "Success Rate by Platform")}>
          <PlatformSuccessChart data={platformSuccessRates} />
        </DeferredChartSlot>

        {/* Status & Hour Distribution */}
        <div className="grid lg:grid-cols-2 gap-6">
          <DeferredChartSlot staggerIndex={4} title={t("charts.statusDistribution", "Status Distribution")}>
            <StatusDistributionChart data={statusData} />
          </DeferredChartSlot>
          <DeferredChartSlot staggerIndex={5} title={t("charts.postsByHour", "Posting Activity by Hour")}>
            <PostingActivityChart data={summary.hourData} />
          </DeferredChartSlot>
        </div>

        {/* Connected Accounts Summary */}
        <ConnectedAccountsSummary
          accounts={accounts}
          getPostCountForPlatform={getPostCountForPlatform}
        />
      </div>
    </>
  );
}
