import { useEffect, useMemo, useState } from "react";
import { useTranslation, Trans } from "react-i18next";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AtSign,
  RefreshCw,
  Loader2,
  Inbox,
  AlertTriangle,
  MessageCircle,
  Sparkles,
} from "lucide-react";
import {
  useThreadsMentions,
  useRefreshThreadsMentions,
  useUpdateThreadsMentionStatus,
  useUpdateThreadsMentionMeta,
  useReplyToThreadsMention,
  useThreadsMentionsFilters,
  useAvailableLabels,
  useMentionsSessionPrimed,
} from "@/hooks/useThreadsMentions";
import { AutomationHandlerCard } from "@/components/messaging/AutomationHandlerCard";
import { ThreadsMentionCard } from "@/components/messaging/threads/ThreadsMentionCard";
import { ThreadsMentionsFilters } from "@/components/messaging/threads/ThreadsMentionsFilters";
import { ThreadsRepliesTab } from "@/components/messaging/threads/replies/ThreadsRepliesTab";
import { ThreadsAuthorAvatarProvider } from "@/components/messaging/threads/ThreadsAuthorAvatarContext";
import { supabase } from "@/integrations/supabase/client";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/useAuth";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { formatDistanceToNow } from "date-fns";
import { Icon3D, GradientRingCard, GradientDivider, Reveal } from "@/components/fx";
import { PlatformIcon } from "@/components/PlatformIcon";

interface ThreadsAccountOption {
  id: string;
  platform_username: string | null;
  avatar_url: string | null;
}

function useThreadsAccountOptions() {
  const { session } = useAuth();
  const userId = session?.user?.id;

  return useQuery({
    queryKey: ["threads-accounts-options", userId],
    queryFn: async (): Promise<ThreadsAccountOption[]> => {
      if (!userId) return [];
      const { data, error } = await supabase
        .from("social_accounts")
        .select("id, platform_username, avatar_url")
        .eq("user_id", userId)
        .eq("platform", "threads")
        .eq("is_active", true)
        .order("connected_at", { ascending: false });
      if (error) throw error;
      return (data || []) as ThreadsAccountOption[];
    },
    enabled: !!userId,
    staleTime: 60_000,
  });
}

export default function ThreadsMentions() {
  const { t } = useTranslation("inbox");
  const { flags, isLoading: flagsLoading } = useFeatureFlags();

  if (flagsLoading) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-sm text-muted-foreground">
          {t("common:loading", "Loading...")}
        </p>
      </div>
    );
  }

  if (!flags.msgThreads) {
    return <Navigate to="/dashboard" replace />;
  }

  return <ThreadsMentionsContent />;
}

function ThreadsMentionsContent() {
  const { t } = useTranslation("inbox");
  const { data: accounts = [], isLoading: accountsLoading } = useThreadsAccountOptions();
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "replies" ? "replies" : "mentions";

  useEffect(() => {
    if (!selectedAccountId && accounts.length > 0) {
      setSelectedAccountId(accounts[0].id);
    }
  }, [accounts, selectedAccountId]);

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) || null,
    [accounts, selectedAccountId],
  );

  const { primed, markPrimed } = useMentionsSessionPrimed();
  const { mentions, unreadCount, lastSyncedAt, isLoading, error, refetch } =
    useThreadsMentions(selectedAccountId, { enabled: primed });
  const refresh = useRefreshThreadsMentions();
  const updateStatus = useUpdateThreadsMentionStatus(selectedAccountId);
  const replyMutation = useReplyToThreadsMention(selectedAccountId);
  const metaMutation = useUpdateThreadsMentionMeta(selectedAccountId);

  const { filters, setFilters, reset, applyFilters } = useThreadsMentionsFilters();
  const availableLabels = useAvailableLabels(mentions);
  const filteredMentions = applyFilters(mentions);

  const handleRefresh = () => {
    if (!selectedAccountId) return;
    markPrimed();
    refresh.mutate(selectedAccountId);
  };

  const handleMarkRead = (id: string) => updateStatus.mutate({ id, status: "read" });
  const handleArchive = (id: string) => updateStatus.mutate({ id, status: "archived" });

  const noAccounts = !accountsLoading && accounts.length === 0;

  return (
    <>
      <div className="w-full space-y-6 pb-12">
        <Reveal>
          <div className="flex items-center gap-3 pt-1">
            <div className="h-12 w-12 rounded-xl border border-border bg-card flex items-center justify-center shrink-0">
              <PlatformIcon platform="threads" size="lg" />
            </div>
            <div>
              <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-foreground">
                {t("threads.title", "Threads Mentions")}
              </h1>
            </div>
          </div>
        </Reveal>

        <GradientDivider tone="violet" />

        {/* No accounts state */}
        {noAccounts && (
          <Reveal delay={80}>
            <GradientRingCard variant="indigo" hoverLift={false} ringIntensity="subtle">
              <div className="flex flex-col items-center text-center space-y-4 py-6">
                <div className="group"><Icon3D icon={AtSign} variant="indigo" size="lg" /></div>
                <div>
                  <h3 className="font-semibold">{t("threads.noAccount", "No Threads account connected")}</h3>
                  <p className="text-sm text-muted-foreground mt-1">
                    {t("threads.noAccountHint", "Connect a Threads account from Profiles to start tracking mentions.")}
                  </p>
                </div>
                <Button asChild className="text-primary-foreground bg-primary">
                  <Link to="/profiles">{t("threads.goProfiles", "Go to Profiles")}</Link>
                </Button>
              </div>
            </GradientRingCard>
          </Reveal>
        )}

        {/* Mentions panel below the persistent logos — same ring-card layout as Comments Manager */}
        {!noAccounts && (
          <Reveal delay={60}>
            <GradientRingCard
              variant="violet"
              padded={false}
              hoverLift={false}
              ringIntensity="subtle"
              innerClassName="p-4 md:p-6"
            >
              <ThreadsAuthorAvatarProvider accountId={selectedAccountId}>
                <AutomationHandlerCard
                  platform="threads"
                  accountId={selectedAccountId}
                  surface="comments"
                />
                <Tabs
                  value={tab}
                  onValueChange={(nextTab) =>
                    setSearchParams(
                      (prev) => {
                        const next = new URLSearchParams(prev);
                        next.set("tab", nextTab);
                        return next;
                      },
                      { replace: true },
                    )
                  }
                  className="w-full"
                >
                  {/* Unified one-line banner: account selector + Mentions/Replies toggle + Refresh + AI settings */}
                  <div className="rounded-2xl border border-border/40 bg-card p-3 sm:p-4 flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <Select
                        value={selectedAccountId || ""}
                        onValueChange={(v) => setSelectedAccountId(v)}
                        disabled={accountsLoading || accounts.length === 0}
                      >
                        <SelectTrigger className="w-full sm:w-[220px]">
                            <SelectValue placeholder={t("accounts.selectThreads", "Select Threads account")}>
                            {selectedAccount && (
                              <span className="flex items-center gap-2">
                                <Avatar className="h-5 w-5">
                                  <AvatarImage src={selectedAccount.avatar_url || ""} />
                                  <AvatarFallback className="text-[10px]">
                                    {(selectedAccount.platform_username || "?").slice(0, 2).toUpperCase()}
                                  </AvatarFallback>
                                </Avatar>
                                <span className="truncate">@{selectedAccount.platform_username}</span>
                              </span>
                            )}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {accounts.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              <span className="flex items-center gap-2">
                                <Avatar className="h-5 w-5">
                                  <AvatarImage src={a.avatar_url || ""} />
                                  <AvatarFallback className="text-[10px]">
                                    {(a.platform_username || "?").slice(0, 2).toUpperCase()}
                                  </AvatarFallback>
                                </Avatar>
                                <span>@{a.platform_username}</span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>

                      {selectedAccountId && unreadCount > 0 && (
                        <Badge variant="default" className="shrink-0 text-white border-0 bg-neutral-900 dark:bg-neutral-800">
                          {t("threads.unreadCount", "{{count}} unread", { count: unreadCount })}
                        </Badge>
                      )}
                    </div>

                    <TabsList className="bg-muted rounded-lg p-1 h-auto">
                      <TabsTrigger value="mentions" className="rounded-lg">
                        <AtSign className="h-4 w-4 me-1.5" />
                        {t("threads.mentions", "Mentions")}
                      </TabsTrigger>
                      <TabsTrigger value="replies" className="rounded-lg">
                        <MessageCircle className="h-4 w-4 me-1.5" />
                        {t("threads.replies", "Replies")}
                      </TabsTrigger>
                    </TabsList>

                    <div className="flex items-center gap-2 sm:ms-auto flex-wrap">
                      <Button
                        onClick={handleRefresh}
                        disabled={!selectedAccountId || refresh.isPending}
                        size="sm"
                        className="text-white hover:opacity-90 bg-neutral-900 dark:bg-neutral-800"
                      >
                        {refresh.isPending ? (
                          <Loader2 className="h-4 w-4 me-2 animate-spin" />
                        ) : (
                          <RefreshCw className="h-4 w-4 me-2" />
                        )}
                        {t("common:refresh", "Refresh")}
                      </Button>
                      {lastSyncedAt && (
                        <span className="text-xs text-muted-foreground hidden lg:inline">
                          {t("threads.lastSynced", "Last synced {{time}}", { time: formatDistanceToNow(new Date(lastSyncedAt), { addSuffix: true }) })}
                        </span>
                      )}
                      <Button asChild variant="outline" size="sm" className="gap-2 border-border hover:bg-muted">
                        <Link to="/platforms/threads/agent?surface=dms">
                          <Sparkles className="w-4 h-4 text-foreground" />
                          <span className="hidden sm:inline">{t("threads.aiSettings", "AI & Automation Settings")}</span>
                          <span className="sm:hidden">AI</span>
                        </Link>
                      </Button>
                    </div>
                  </div>

                    {/* MENTIONS TAB */}
                    <TabsContent value="mentions" className="mt-4 space-y-4">
                      {selectedAccountId && !isLoading && mentions.length > 0 && (
                        <ThreadsMentionsFilters
                          filters={filters}
                          setFilters={setFilters}
                          reset={reset}
                          availableLabels={availableLabels}
                        />
                      )}

                      {selectedAccountId && (
                        <div className="space-y-3">
                          {isLoading && (
                            <>
                              {[0, 1, 2, 3].map((i) => (
                                <Card key={i}>
                                  <CardContent className="p-4 space-y-3">
                                    <div className="flex items-center gap-3">
                                      <Skeleton className="h-9 w-9 rounded-full" />
                                      <div className="space-y-2 flex-1">
                                        <Skeleton className="h-3 w-32" />
                                        <Skeleton className="h-3 w-20" />
                                      </div>
                                    </div>
                                    <Skeleton className="h-4 w-full" />
                                    <Skeleton className="h-4 w-3/4" />
                                  </CardContent>
                                </Card>
                              ))}
                            </>
                          )}

                          {!isLoading && error && (
                            <GradientRingCard variant="rose" padded={false} hoverLift={false} ringIntensity="subtle" innerClassName="p-6 text-center space-y-3">
                              <AlertTriangle className="h-6 w-6 text-rose-500 mx-auto" />
                              <p className="text-sm text-muted-foreground">
                                {t("threads.failedLoad", "Failed to load mentions.")}
                              </p>
                              <Button variant="outline" size="sm" className="border-rose-500/40 hover:bg-rose-500/10" onClick={() => refetch()}>
                                {t("common:retry", "Retry")}
                              </Button>
                            </GradientRingCard>
                          )}

                          {!primed && (
                            <GradientRingCard variant="indigo" hoverLift={false} ringIntensity="subtle">
                              <div className="flex flex-col items-center text-center space-y-3 py-4">
                                <div className="group"><Icon3D icon={Inbox} variant="indigo" size="md" /></div>
                                <p className="text-sm font-medium">
                                  {t("threads.notLoaded", "Mentions are not loaded yet.")}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  <Trans ns="inbox" i18nKey="threads.notLoadedHint" components={{ strong: <strong /> }}>
                                    Click <strong>Refresh</strong> to fetch the latest mentions from Threads. Results reset when you close the browser.
                                  </Trans>
                                </p>
                              </div>
                            </GradientRingCard>
                          )}

                          {primed && !isLoading && !error && mentions.length === 0 && (
                            <GradientRingCard variant="indigo" hoverLift={false} ringIntensity="subtle">
                              <div className="flex flex-col items-center text-center space-y-3 py-4">
                                <div className="group"><Icon3D icon={Inbox} variant="indigo" size="md" /></div>
                                <p className="text-sm font-medium">
                                  {t("threads.noMentions", "No mentions found for this Threads account yet.")}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  <Trans ns="inbox" i18nKey="threads.noMentionsHint" components={{ strong: <strong /> }}>
                                    Click <strong>Refresh</strong> to fetch the latest mentions from Threads.
                                  </Trans>
                                </p>
                              </div>
                            </GradientRingCard>
                          )}

                          {!isLoading && !error && mentions.length > 0 && filteredMentions.length === 0 && (
                            <div className="rounded-2xl border border-border/40 bg-card p-6 text-center space-y-3">
                              <Inbox className="h-6 w-6 text-muted-foreground mx-auto" />
                              <p className="text-sm text-muted-foreground">
                                {t("threads.noMatch", "No mentions match your current filters.")}
                              </p>
                              <Button variant="outline" size="sm" className="border-input hover:bg-muted" onClick={reset}>
                                {t("threads.resetFilters", "Reset filters")}
                              </Button>
                            </div>
                          )}

                          {!isLoading && !error && filteredMentions.length > 0 && (
                            <>
                              {filteredMentions.map((m) => (
                                <ThreadsMentionCard
                                  key={m.id}
                                  mention={m}
                                  isUpdating={updateStatus.isPending && updateStatus.variables?.id === m.id}
                                  isReplying={replyMutation.isPending && replyMutation.variables?.id === m.id}
                                  isMetaUpdating={metaMutation.isPending && metaMutation.variables?.id === m.id}
                                  onMarkRead={handleMarkRead}
                                  onArchive={handleArchive}
                                  onReply={(id, text) => replyMutation.mutate({ id, text })}
                                  onMetaChange={(id, patch) => metaMutation.mutate({ id, patch })}
                                  onStatusChange={(id, status) => updateStatus.mutate({ id, status })}
                                />
                              ))}
                            </>
                          )}
                        </div>
                      )}
                    </TabsContent>

                    {/* REPLIES TAB */}
                    <TabsContent value="replies" className="mt-4">
                      <ThreadsRepliesTab accountId={selectedAccountId} />
                    </TabsContent>
                  </Tabs>
              </ThreadsAuthorAvatarProvider>
            </GradientRingCard>
          </Reveal>
        )}
      </div>
    </>
  );
}
