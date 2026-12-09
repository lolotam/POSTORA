import { enqueuePostPublish } from "@/features/publishing/infrastructure/enqueuePostPublish";
import {
  bulkRescheduleRefusalMessage,
  parsePostQuotaError,
  usePostQuotaMessages,
} from "@/features/post-quota";
import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import { usePosts, Post } from "@/hooks/usePosts";
import { useSocialAccounts } from "@/hooks/useSocialAccounts";
import { useSocialProfiles } from "@/hooks/useSocialProfiles";
import { Platform } from "@/lib/types";
import { format, isFuture, differenceInSeconds } from "date-fns";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Textarea } from "@/components/ui/textarea";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Search,
  Clock,
  Calendar as CalendarIcon,
  
  MoreHorizontal,
  Loader2,
  Edit,
  XCircle,
  Send,
  AlertTriangle,
  RefreshCw,
  User,
  Zap,
  FolderOpen,
  Filter,
  CheckSquare,
  CalendarClock,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { GradientHeading, GradientRingCard, Icon3D, Reveal, GradientDivider } from "@/components/fx";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { ScheduledPostMedia, type ScheduledMediaItem } from "@/components/scheduled/ScheduledPostMedia";
import { MediaLightboxDialog } from "@/components/scheduled/MediaLightboxDialog";
import { AccountAvatar } from "@/components/AccountAvatar";
import { PlatformAccountMultiSelect } from "@/components/post/PlatformAccountMultiSelect";
import { useAuth } from "@/hooks/useAuth";
import { useUserRole } from "@/hooks/useUserRole";
import { getScheduledPostTypes } from "@/components/scheduled/scheduledMediaControls";
import {
  buildScheduledBoard,
  CancelWhatsAppDialog,
  isOverdueWhen,
  RescheduleWhatsAppDialog,
  selectablePostIds,
  useWhatsAppScheduledItems,
  WhatsAppScheduledCard,
} from "@/features/scheduled";
import {
  SCHEDULED_CANCEL_BLOCKED,
  SCHEDULED_CHANGE_BLOCKED,
  SCHEDULED_RESCHEDULE_TOO_SOON,
  useWhatsAppScheduledMutations,
} from "@/hooks/useWhatsAppScheduledMessages";

// Countdown timer component
function CountdownTimer({ scheduledAt }: { scheduledAt: string }) {
  const [timeLeft, setTimeLeft] = useState("");
  const [isOverdue, setIsOverdue] = useState(false);

  useEffect(() => {
    const updateTimer = () => {
      const now = new Date();
      const scheduled = new Date(scheduledAt);
      const diffSeconds = differenceInSeconds(scheduled, now);

      if (diffSeconds <= 0) {
        setIsOverdue(true);
        const overdueDiff = Math.abs(diffSeconds);
        const hours = Math.floor(overdueDiff / 3600);
        const minutes = Math.floor((overdueDiff % 3600) / 60);
        const seconds = overdueDiff % 60;
        setTimeLeft(`-${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`);
      } else {
        setIsOverdue(false);
        const hours = Math.floor(diffSeconds / 3600);
        const minutes = Math.floor((diffSeconds % 3600) / 60);
        const seconds = diffSeconds % 60;
        setTimeLeft(`${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`);
      }
    };

    updateTimer();
    const interval = setInterval(updateTimer, 1000);
    return () => clearInterval(interval);
  }, [scheduledAt]);

  return (
    <div
      className={cn(
        "font-mono text-xs px-2.5 py-1 rounded-full inline-flex items-center gap-1 border tabular-nums",
        isOverdue
          ? "text-rose-600 dark:text-rose-300 border-rose-400/40 bg-rose-500/15"
          : "text-emerald-700 dark:text-emerald-300 border-emerald-400/40 bg-emerald-500/15"
      )}
    >
      <Clock className="w-3 h-3" />
      {timeLeft}
    </div>
  );
}

export default function ScheduledPosts() {
  const { t } = useTranslation("calendar");
  const { t: tInbox } = useTranslation("inbox");
  const quotaMessages = usePostQuotaMessages();
  const { formatMessage: formatQuotaMessage } = quotaMessages;
  const [search, setSearch] = useState("");
  const [editPost, setEditPost] = useState<Post | null>(null);
  const [cancelPost, setCancelPost] = useState<Post | null>(null);
  const [editCaption, setEditCaption] = useState("");
  const [editScheduledDate, setEditScheduledDate] = useState<Date | undefined>();
  const [editScheduledTime, setEditScheduledTime] = useState("");
  const [editPlatforms, setEditPlatforms] = useState<Platform[]>([]);
  const [editAccountIds, setEditAccountIds] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [publishingPostId, setPublishingPostId] = useState<string | null>(null);
  const { data: posts = [], isLoading, error: postsError, refetch, isFetching } = usePosts();
  const whatsAppSchedule = useWhatsAppScheduledItems({ kind: "active" });
  const { cancel: cancelWhatsApp, reschedule: rescheduleWhatsApp } = useWhatsAppScheduledMutations();
  const [rescheduleId, setRescheduleId] = useState<string | null>(null);
  const [cancelWhatsAppId, setCancelWhatsAppId] = useState<string | null>(null);
  const { data: socialAccounts = [] } = useSocialAccounts();
  const { data: socialProfiles = [] } = useSocialProfiles();
  const { user } = useAuth();
  const { isAdmin } = useUserRole();
  const { data: mediaFolders = [] } = useQuery({
    queryKey: ["media-folders", user?.id],
    queryFn: async () => {
      if (!user) return [];
      const { data, error } = await supabase
        .from("media_folders")
        .select("id, name, full_path")
        .eq("user_id", user.id)
        .order("full_path", { ascending: true });
      if (error) throw error;
      return data;
    },
    enabled: !!user,
  });
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Bulk selection state
  const [selectedPostIds, setSelectedPostIds] = useState<Set<string>>(new Set());
  const [isBulkCancelling, setIsBulkCancelling] = useState(false);
  const [showBulkCancelDialog, setShowBulkCancelDialog] = useState(false);
  const [showBulkRescheduleDialog, setShowBulkRescheduleDialog] = useState(false);
  const [bulkScheduledDate, setBulkScheduledDate] = useState<Date | undefined>();
  const [bulkScheduledTime, setBulkScheduledTime] = useState("");
  const [isBulkRescheduling, setIsBulkRescheduling] = useState(false);

  // Media lightbox state
  const [lightbox, setLightbox] = useState<{ items: ScheduledMediaItem[]; index: number } | null>(null);

  // Filter state
  const [platformFilter, setPlatformFilter] = useState<Platform | "all">("all");
  const [profileFilter, setProfileFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "overdue">("all");

  // Create lookup maps for accounts and profiles
  const accountsMap = new Map(socialAccounts.map(acc => [acc.id, acc]));
  const profilesMap = new Map(socialProfiles.map(p => [p.id, p]));

  // Helper to get account details for a post
  const getPostAccounts = (post: Post) => {
    const accountIds = post.metadata?.selected_account_ids || [];
    return accountIds
      .map(id => accountsMap.get(id))
      .filter(Boolean);
  };

  // Helper to get unique profiles for a post
  const getPostProfiles = (post: Post) => {
    const accounts = getPostAccounts(post);
    const profileIds = [...new Set(accounts.map(acc => acc?.social_profile_id).filter(Boolean))];
    return profileIds.map(id => profilesMap.get(id as string)).filter(Boolean);
  };

  // Auto-refresh every 30 seconds
  useEffect(() => {
    const interval = setInterval(() => {
      refetch();
    }, 30000);
    return () => clearInterval(interval);
  }, [refetch]);

  const allPlatformsInPosts = [...new Set(posts.flatMap(p => p.platforms || []))].filter((platform) => platform !== "whatsapp");
  const accountFallback = tInbox("scheduled.accountFallback", "WhatsApp account");
  const boardNow = new Date();
  const board = buildScheduledBoard({
    posts,
    messages: whatsAppSchedule.data?.messages ?? [],
    search,
    platform: platformFilter,
    profileId: profileFilter,
    status: statusFilter,
    now: boardNow,
    accountFallback,
    profileIdsForPost: (post) => getPostProfiles(post).flatMap((profile) => profile?.id ? [profile.id] : []),
  });
  const postIds = selectablePostIds(board);

  // Bulk selection handlers
  const togglePostSelection = (postId: string) => {
    setSelectedPostIds(prev => {
      const newSet = new Set(prev);
      if (newSet.has(postId)) {
        newSet.delete(postId);
      } else {
        newSet.add(postId);
      }
      return newSet;
    });
  };

  const selectAllPosts = () => {
    const allSelected = postIds.length > 0 && postIds.every((id) => selectedPostIds.has(id));
    setSelectedPostIds(allSelected ? new Set() : new Set(postIds));
  };

  const clearSelection = () => {
    setSelectedPostIds(new Set());
  };

  // Bulk cancel handler
  const handleBulkCancel = async () => {
    if (selectedPostIds.size === 0) return;
    setIsBulkCancelling(true);

    try {
      const { error } = await supabase
        .from("posts")
        .delete()
        .in("id", Array.from(selectedPostIds));

      if (error) throw error;

      toast({
        title: t("toast.postsCancelled", "Posts cancelled"),
        description: t("toast.postsCancelledDesc", "Successfully cancelled {{count}} scheduled posts.", {
          count: selectedPostIds.size,
        }),
      });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
      setSelectedPostIds(new Set());
      setShowBulkCancelDialog(false);
    } catch (error) {
      console.error("Bulk cancel error:", error);
      toast({
        title: t("toast.cancelFailed", "Cancel failed"),
        description: error instanceof Error ? error.message : t("toast.failedToCancel", "Failed to cancel posts"),
        variant: "destructive",
      });
    } finally {
      setIsBulkCancelling(false);
    }
  };

  // Bulk reschedule handler
  const handleBulkReschedule = async () => {
    if (selectedPostIds.size === 0 || !bulkScheduledDate || !bulkScheduledTime) return;
    setIsBulkRescheduling(true);

    try {
      const [hours, minutes] = bulkScheduledTime.split(":").map(Number);
      const scheduledAt = new Date(bulkScheduledDate);
      scheduledAt.setHours(hours, minutes, 0, 0);

      if (!isFuture(scheduledAt)) {
        toast({
          title: t("toast.invalidDate", "Invalid date"),
          description: t("toast.futureRequired", "Scheduled time must be in the future."),
          variant: "destructive",
        });
        setIsBulkRescheduling(false);
        return;
      }

      const { error } = await supabase
        .from("posts")
        .update({ scheduled_at: scheduledAt.toISOString() })
        .in("id", Array.from(selectedPostIds));

      if (error) {
        // The day the posts are moved to may be full. The refusal carries the
        // quota of that day, so the customer reads how much room it has left
        // instead of a raw database sentence. A refusal of a bulk move is
        // worded as a bulk: the customer moved many posts, not one.
        const refusal = parsePostQuotaError(error);
        if (refusal) {
          throw new Error(bulkRescheduleRefusalMessage(
            refusal,
            quotaMessages,
            selectedPostIds.size,
          ));
        }
        throw error;
      }

      toast({
        title: t("toast.postsRescheduled", "Posts rescheduled"),
        description: t("toast.postsRescheduledDesc", "Successfully rescheduled {{count}} posts to {{date}}.", {
          count: selectedPostIds.size,
          date: format(scheduledAt, "PPP 'at' p"),
        }),
      });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
      setSelectedPostIds(new Set());
      setShowBulkRescheduleDialog(false);
      setBulkScheduledDate(undefined);
      setBulkScheduledTime("");
    } catch (error) {
      console.error("Bulk reschedule error:", error);
      toast({
        title: t("toast.rescheduleFailed", "Reschedule failed"),
        description: error instanceof Error ? error.message : t("toast.failedToReschedule", "Failed to reschedule posts"),
        variant: "destructive",
      });
    } finally {
      setIsBulkRescheduling(false);
    }
  };

  const handleEditClick = (post: Post) => {
    setEditPost(post);
    setEditCaption(post.caption || "");
    setEditPlatforms((post.platforms || []) as Platform[]);
    setEditAccountIds(post.metadata?.selected_account_ids || []);
    if (post.scheduled_at) {
      const date = new Date(post.scheduled_at);
      setEditScheduledDate(date);
      setEditScheduledTime(format(date, "HH:mm"));
    }
  };

  const handleSaveEdit = async () => {
    if (!editPost || !editScheduledDate || !editScheduledTime) return;

    setIsSaving(true);

    try {
      const [hours, minutes] = editScheduledTime.split(":").map(Number);
      const scheduledAt = new Date(editScheduledDate);
      scheduledAt.setHours(hours, minutes, 0, 0);

      if (!isFuture(scheduledAt)) {
        toast({
          title: t("toast.invalidDate", "Invalid date"),
          description: t("toast.futureRequired", "Scheduled time must be in the future."),
          variant: "destructive",
        });
        setIsSaving(false);
        return;
      }

      const nextMetadata = {
        ...(editPost.metadata ?? {}),
        selected_account_ids: editAccountIds,
      };

      const { error } = await supabase
        .from("posts")
        .update({
          caption: editCaption,
          scheduled_at: scheduledAt.toISOString(),
          platforms: editPlatforms,
          metadata: nextMetadata,
        })
        .eq("id", editPost.id);

      if (error) {
        // The day the post is moved to may be full, or the post may be owned
        // by a queued retry. The refusal says which.
        const refusal = parsePostQuotaError(error);
        if (refusal) throw new Error(formatQuotaMessage(refusal));
        throw error;
      }

      toast({
        title: t("toast.postUpdated", "Post updated"),
        description: t("toast.postUpdatedDesc", "The scheduled post has been updated."),
      });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
      setEditPost(null);
    } catch (error) {
      console.error("Update error:", error);
      toast({
        title: t("toast.updateFailed", "Update failed"),
        description: error instanceof Error ? error.message : t("toast.failedToUpdate", "Failed to update post"),
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancelPost = async () => {
    if (!cancelPost) return;

    setIsCancelling(true);

    try {
      const { error } = await supabase
        .from("posts")
        .delete()
        .eq("id", cancelPost.id);

      if (error) throw error;

      toast({
        title: t("toast.postCancelledSingle", "Post cancelled"),
        description: t("toast.postCancelledSingleDesc", "The scheduled post has been cancelled and removed."),
      });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
      queryClient.invalidateQueries({ queryKey: ["post_stats"] });
      setCancelPost(null);
    } catch (error) {
      console.error("Cancel error:", error);
      toast({
        title: t("toast.cancelFailed", "Cancel failed"),
        description: error instanceof Error ? error.message : t("toast.failedToCancelSingle", "Failed to cancel post"),
        variant: "destructive",
      });
    } finally {
      setIsCancelling(false);
    }
  };

  const handlePublishNow = async (post: Post) => {
    setPublishingPostId(post.id);

    try {
      const acceptance = await enqueuePostPublish({ postId: post.id, mode: "publish_now" });
      if (acceptance.accepted === false) {
        // A DETERMINISTIC refusal carries the code that names it, so the
        // customer reads the limit they reached instead of a sentence about a
        // request that could not be confirmed. The refusal may name a daily
        // or a monthly limit, the TikTok cap of one account, a past
        // schedule, a queued retry or a closed post, and each of them has its
        // own sentence. A fault whose outcome really is unknown carries no
        // refusal and keeps the "could not confirm" wording below.
        if (acceptance.refusal) {
          throw new Error(formatQuotaMessage(acceptance.refusal));
        }
        throw new Error(t("common:publishing.unconfirmed", "Could not confirm the publish request. Check History for its status."));
      }

      toast({
        title: t("common:publishing.submitted", "Submitted, publishing"),
        description: t("toast.publishingStartedDesc", "Your post is now being published."),
      });

      queryClient.invalidateQueries({ queryKey: ["posts"] });
    } catch (error) {
      console.error("Publish error:", error);
      toast({
        title: t("toast.publishFailed", "Publish failed"),
        description: error instanceof Error ? error.message : t("toast.failedToPublish", "Failed to publish post"),
        variant: "destructive",
      });
    } finally {
      setPublishingPostId(null);
    }
  };

  // Count overdue posts
  const overdueCount = board.filter((entry) => isOverdueWhen(entry.when, boardNow)).length;
  const boardLoading = isLoading || whatsAppSchedule.isLoading;
  const whatsAppError = whatsAppSchedule.error;
  const rescheduleEntry = board.find((entry) => entry.kind === "whatsapp" && entry.id === rescheduleId);
  const cancelEntry = board.find((entry) => entry.kind === "whatsapp" && entry.id === cancelWhatsAppId);

  return (
    <>
      <div className="space-y-8">
        {/* Header */}
        <Reveal>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 group">
            <div className="flex items-center gap-4">
              <Icon3D icon={Clock} variant="amber" size="md" />
              <div>
                <GradientHeading as="h1" preset="amber-rose-violet" size="xl">
                  {t("header.scheduledTitle", "Scheduled Posts")}
                </GradientHeading>
                <p className="text-muted-foreground mt-1">
                  {t("header.scheduledSubtitle", "Manage upcoming scheduled posts and WhatsApp messages.")}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void refetch();
                  void whatsAppSchedule.refetch();
                }}
                disabled={isFetching || whatsAppSchedule.isFetching}
                className="gap-2 rounded-full border border-border/60 bg-card hover:bg-amber-500/10 hover:text-amber-600"
              >
                <RefreshCw className={cn("w-4 h-4", (isFetching || whatsAppSchedule.isFetching) && "animate-spin")} />
                {t("common:refresh", "Refresh")}
              </Button>
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border border-amber-400/40 text-amber-700 dark:text-amber-300 tabular-nums bg-amber-500/15">
                <CalendarClock className="w-3.5 h-3.5" />
                {t("header.scheduledCount", "{{count}} scheduled", { count: board.length })}
              </span>
              {overdueCount > 0 && (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border border-rose-400/40 text-rose-600 dark:text-rose-300 tabular-nums bg-rose-500/15">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {t("header.overdueCount", "{{count}} overdue", { count: overdueCount })}
                </span>
              )}
              {user?.email && (
                <span
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium border border-border/60 bg-card text-muted-foreground"
                  title={t("header.viewingPostsFor", "Currently viewing posts for {{email}}", { email: user.email })}
                >
                  <User className="w-3.5 h-3.5" />
                  <span className="max-w-[200px] truncate">{user.email}</span>
                </span>
              )}
            </div>
          </div>
        </Reveal>

        <GradientDivider tone="rose" />

        {/* Search and Filters */}
        <Reveal delay={80}>
          <GradientRingCard variant="cyan" hoverLift={false} ringIntensity="subtle" innerClassName="p-4 md:p-5">
            <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center group">
              <div className="hidden md:flex">
                <Icon3D icon={Filter} variant="cyan" size="sm" />
              </div>
              <div className="relative flex-1 max-w-md">
                <Search className="absolute start-3 top-1/2 -translate-y-1/2 w-4 h-4 text-cyan-500/80" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("filters.searchPlaceholder", "Search scheduled posts and messages...")}
                  className="ps-10 rounded-full bg-background border-border/60 focus-visible:ring-cyan-500/40"
                />
              </div>
          
          {/* Platform Filter */}
          <Select value={platformFilter} onValueChange={(v) => setPlatformFilter(v as Platform | "all")}>
            <SelectTrigger className="w-[160px] rounded-full bg-background border-border/60">
              <SelectValue placeholder={t("filters.platform", "Platform")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allPlatforms", "All Platforms")}</SelectItem>
              <SelectItem value="whatsapp">
                <div className="flex items-center gap-2">
                  <PlatformIcon platform="whatsapp" size="xs" />
                  {t("filters.whatsapp", "WhatsApp")}
                </div>
              </SelectItem>
              {allPlatformsInPosts.map((platform) => (
                <SelectItem key={platform} value={platform}>
                  <div className="flex items-center gap-2">
                    <PlatformIcon platform={platform as Platform} size="xs" />
                    {getPlatformName(platform as Platform)}
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Profile Filter */}
          <Select value={profileFilter} onValueChange={setProfileFilter}>
            <SelectTrigger className="w-[160px] rounded-full bg-background border-border/60">
              <SelectValue placeholder={t("filters.profile", "Profile")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allProfiles", "All Profiles")}</SelectItem>
              {socialProfiles.map((profile) => (
                <SelectItem key={profile.id} value={profile.id}>
                  {profile.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Status Filter */}
          <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as "all" | "pending" | "overdue")}>
            <SelectTrigger className="w-[140px] rounded-full bg-background border-border/60">
              <SelectValue placeholder={t("filters.status", "Status")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allStatus", "All Status")}</SelectItem>
              <SelectItem value="pending">{t("filters.pending", "Pending")}</SelectItem>
              <SelectItem value="overdue">{t("filters.overdue", "Overdue")}</SelectItem>
            </SelectContent>
          </Select>
            </div>
          </GradientRingCard>
        </Reveal>

        {/* Bulk Actions Bar */}
        {selectedPostIds.size > 0 && (
          <GradientRingCard variant="violet" hoverLift={false} active innerClassName="p-3 md:p-4">
            <div className="flex flex-wrap items-center gap-3 group">
              <Icon3D icon={CheckSquare} variant="violet" size="sm" />
              <div className="flex items-center gap-2">
                <Checkbox
                  checked={postIds.length > 0 && postIds.every((id) => selectedPostIds.has(id))}
                  onCheckedChange={selectAllPosts}
                />
                <span className="text-sm font-medium">
                  {t("bulk.selectedCount", "{{count}} selected", { count: selectedPostIds.size })}
                </span>
              </div>
              <div className="flex-1" />
              <Button
                size="sm"
                onClick={() => setShowBulkRescheduleDialog(true)}
                className="gap-2 rounded-full text-white shadow-md bg-neutral-900 dark:bg-neutral-800 hover:bg-neutral-800 dark:hover:bg-neutral-700"
              >
                <CalendarIcon className="w-4 h-4" />
                {t("bulk.reschedule", "Reschedule")}
              </Button>
              <Button
                size="sm"
                onClick={() => setShowBulkCancelDialog(true)}
                className="gap-2 rounded-full text-white shadow-md bg-neutral-900 dark:bg-neutral-800 hover:bg-rose-600"
              >
                <XCircle className="w-4 h-4" />
                {t("bulk.cancelSelected", "Cancel Selected")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={clearSelection}
                className="rounded-full"
              >
                {t("bulk.clear", "Clear")}
              </Button>
            </div>
          </GradientRingCard>
        )}

        {/* Posts Grid */}
        {boardLoading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-8 h-8 animate-spin text-amber-500" />
          </div>
        ) : postsError || whatsAppError ? (
          <Reveal delay={80}>
            <GradientRingCard variant="rose" hoverLift={false} innerClassName="py-16 text-center">
              <div className="group inline-flex flex-col items-center gap-4">
                <Icon3D icon={AlertTriangle} variant="rose" size="lg" />
                <h3 className="text-lg font-semibold">
                  {postsError
                    ? t("error.failedToLoad", "Failed to load scheduled posts")
                    : t("error.whatsappFailed", "Couldn't load scheduled WhatsApp messages.")}
                </h3>
                <p className="text-muted-foreground max-w-md text-sm">
                  {postsError?.message?.includes("JWT") || postsError?.message?.includes("auth") || postsError?.message?.includes("session")
                    ? t("error.sessionExpired", "Your session may have expired. Please refresh the page or log in again.")
                    : postsError?.message || (whatsAppError instanceof Error ? whatsAppError.message : null) || t("error.unexpected", "An unexpected error occurred while fetching your posts.")}
                </p>
                <div className="flex gap-3">
                  <Button variant="outline" size="sm" className="gap-2 rounded-full" onClick={() => { void refetch(); void whatsAppSchedule.refetch(); }}>
                    <RefreshCw className="w-4 h-4" />
                    {t("error.tryAgain", "Try Again")}
                  </Button>
                  <Button size="sm" className="gap-2 rounded-full" onClick={() => window.location.href = "/auth"}>
                    {t("error.logInAgain", "Log In Again")}
                  </Button>
                </div>
              </div>
            </GradientRingCard>
          </Reveal>
        ) : board.length === 0 ? (
          <Reveal delay={120}>
            <GradientRingCard variant="sky" hoverLift={false} innerClassName="py-16 text-center">
              <div className="group inline-flex flex-col items-center gap-4">
                <Icon3D icon={CalendarClock} variant="sky" size="lg" />
                <h3 className="text-lg font-semibold">{t("empty.title", "No scheduled posts or messages")}</h3>
                <p className="text-muted-foreground max-w-md">
                  {search
                    ? t("empty.noSearchMatch", "Nothing matches your search")
                    : posts.length === 0 && (whatsAppSchedule.data?.messages.length ?? 0) === 0 && !isAdmin
                      ? t("empty.noPostsNonAdmin", "You don't have any scheduled posts under this account. If you expected to see posts here, make sure you're logged in with the account that created them.")
                      : t("empty.noUpcoming", "You don't have any upcoming scheduled posts or WhatsApp messages.")}
                </p>
                {posts.length === 0 && !isAdmin && user?.email && (
                  <p className="text-xs text-muted-foreground/70 max-w-md">
                    {t("empty.signedInAs", "Currently signed in as {{email}}", { email: user.email })}
                  </p>
                )}
                {!search && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="gap-2 rounded-full mt-2"
                    onClick={() => window.location.href = "/history"}
                  >
                    <Clock className="w-4 h-4" />
                    {t("empty.viewHistory", "View Published History")}
                  </Button>
                )}
              </div>
            </GradientRingCard>
          </Reveal>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {board.map((entry, index) => {
              if (entry.kind === "whatsapp") {
                return (
                  <Reveal key={`whatsapp-${entry.id}`} delay={Math.min(index * 40, 320)}>
                    <WhatsAppScheduledCard
                      model={entry.model}
                      overdue={isOverdueWhen(entry.when, boardNow)}
                      onReschedule={() => setRescheduleId(entry.id)}
                      onCancel={() => setCancelWhatsAppId(entry.id)}
                    />
                  </Reveal>
                );
              }
              const post = entry.post;
              const isPublishing = publishingPostId === post.id;
              const isOverdue = isOverdueWhen(entry.when, boardNow);
              const postAccounts = getPostAccounts(post);
              const postProfiles = getPostProfiles(post);
              const postType = post.source === "api" ? "API" : "Manual";
              const contentTypes = getScheduledPostTypes(post.metadata, post.platforms);

              return (
                <Reveal key={`post-${post.id}`} delay={Math.min(index * 40, 320)}>
                  <GradientRingCard
                    variant={isOverdue ? "rose" : "emerald"}
                    hoverLift
                    ringIntensity="normal"
                    innerClassName="p-0 overflow-hidden"
                  >
                  <CardHeader className="pb-3 pt-5 px-5">
                    {/* Header: Checkbox + Status badges + Actions */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          checked={selectedPostIds.has(post.id)}
                          onCheckedChange={() => togglePostSelection(post.id)}
                          className="mt-0.5"
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          {/* Status Badge */}
                          {isOverdue ? (
                            <Badge variant="destructive" className="gap-1 text-xs">
                              <AlertTriangle className="w-3 h-3" />
                              {t("card.overdue", "Overdue")}
                            </Badge>
                          ) : (
                            <Badge variant="secondary" className="gap-1 text-xs">
                              <Clock className="w-3 h-3" />
                              {t("card.pending", "Pending")}
                            </Badge>
                          )}
                          {/* Type Badge */}
                          <Badge variant="outline" className="gap-1 text-xs">
                            {postType === "API" ? <Zap className="w-3 h-3" /> : <User className="w-3 h-3" />}
                            {postType === "API" ? "API" : t("card.manual", "Manual")}
                          </Badge>
                          {contentTypes.map((type) => (
                            <Badge key={type} variant="outline" className="text-xs capitalize">
                              {type}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" aria-label={t("card.viewMoreOptions", "View more options")}>
                            <MoreHorizontal className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => handleEditClick(post)} className="gap-2">
                            <Edit className="w-4 h-4" />
                            {t("card.quickEdit", "Quick Edit")}
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => window.location.href = `/post?edit=${post.id}`} className="gap-2">
                            <FolderOpen className="w-4 h-4" />
                            {t("card.editInComposer", "Edit in Composer")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => handlePublishNow(post)}
                            disabled={isPublishing}
                            className="gap-2"
                          >
                            {isPublishing ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Send className="w-4 h-4" />
                            )}
                            {t("card.publishNow", "Publish Now")}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            onClick={() => setCancelPost(post)}
                            className="text-destructive gap-2"
                          >
                            <XCircle className="w-4 h-4" />
                            {t("card.cancelPost", "Cancel Post")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4 px-5 pb-5">
                    {/* Caption */}
                    <div>
                      <HoverCard openDelay={200} closeDelay={100}>
                        <HoverCardTrigger asChild>
                          <p className="text-sm line-clamp-3 text-foreground cursor-pointer hover:text-primary transition-colors">
                            {post.caption || <span className="text-muted-foreground italic">{t("common:noCaption", "No caption")}</span>}
                          </p>
                        </HoverCardTrigger>
                        {post.caption && (
                          <HoverCardContent className="max-w-md w-[28rem] max-h-[60vh] overflow-y-auto">
                            <p className="text-sm whitespace-pre-wrap text-foreground">{post.caption}</p>
                          </HoverCardContent>
                        )}
                      </HoverCard>
                    </div>

                    {/* Media thumbnails */}
                    {user && post.media_file_ids && post.media_file_ids.length > 0 && (
                      <ScheduledPostMedia
                        mediaFileIds={post.media_file_ids}
                        mediaFolders={mediaFolders}
                        userId={user.id}
                        onOpen={(items, index) => setLightbox({ items, index })}
                      />
                    )}


                    {/* Profiles */}
                    {postProfiles.length > 0 && (
                      <div className="flex items-center gap-2">
                        <FolderOpen className="w-4 h-4 text-muted-foreground shrink-0" />
                        <div className="flex flex-wrap gap-1">
                          {postProfiles.map((profile: any) => (
                            <Badge key={profile.id} variant="secondary" className="text-xs">
                              {profile.name}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Accounts (avatar with integrated platform icon) */}
                    <div className="flex flex-wrap items-center gap-3">
                      {postAccounts.slice(0, 6).map((account: any) => (
                        <AccountAvatar
                          key={account.id}
                          platform={account.platform}
                          avatarUrl={account.avatar_url}
                          name={account.platform_username}
                          size="md"
                          title={`@${account.platform_username} (${getPlatformName(account.platform)})`}
                        />
                      ))}
                      {postAccounts.length > 6 && (
                        <div className="w-10 h-10 rounded-full bg-muted border-2 border-background flex items-center justify-center text-xs text-muted-foreground">
                          +{postAccounts.length - 6}
                        </div>
                      )}
                      {postAccounts.length === 0 && post.platforms.length > 0 && (
                        // Fallback: no account avatars — show platform icons only
                        post.platforms.map((platform) => (
                          <div
                            key={platform}
                            className="w-10 h-10 rounded-full bg-muted/60 border-2 border-background flex items-center justify-center"
                            title={getPlatformName(platform as Platform)}
                          >
                            <PlatformIcon platform={platform as Platform} size="sm" />
                          </div>
                        ))
                      )}
                      {postAccounts.length === 0 && post.platforms.length === 0 && (
                        <span className="text-xs text-muted-foreground">{t("card.noAccounts", "No accounts")}</span>
                      )}
                    </div>

                    {/* Schedule Info */}
                    <div className={cn(
                      "rounded-xl p-3 space-y-2 border",
                      isOverdue
                        ? "border-rose-400/30 bg-rose-500/10"
                        : "border-emerald-400/30 bg-emerald-500/10"
                    )}>
                      <div className="flex items-center justify-between">
                        <div className={cn(
                          "flex items-center gap-1.5 text-sm font-medium",
                          isOverdue ? "text-rose-600 dark:text-rose-300" : "text-emerald-700 dark:text-emerald-300"
                        )}>
                          <CalendarIcon className="w-4 h-4" />
                          {format(new Date(post.scheduled_at!), "MMM d, yyyy")}
                        </div>
                        <span className="text-sm text-muted-foreground tabular-nums">
                          {format(new Date(post.scheduled_at!), "h:mm a")}
                        </span>
                      </div>
                      <CountdownTimer scheduledAt={post.scheduled_at!} />
                    </div>
                  </CardContent>
                  </GradientRingCard>
                </Reveal>
              );
            })}
          </div>
        )}
      </div>

      {/* Edit Dialog */}
      <Dialog open={!!editPost} onOpenChange={(open) => !open && setEditPost(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("editDialog.title", "Edit Scheduled Post")}</DialogTitle>
            <DialogDescription>
              {t("editDialog.desc", "Update the caption or reschedule this post.")}
            </DialogDescription>
          </DialogHeader>

          {editPost && (
            <div className="space-y-4">
              {/* Platforms + Accounts (multi-select) — preview above the caption */}
              <PlatformAccountMultiSelect
                accounts={socialAccounts as any}
                selectedPlatforms={editPlatforms}
                selectedAccountIds={editAccountIds}
                onPlatformsChange={setEditPlatforms}
                onAccountsChange={setEditAccountIds}
              />

              {/* Caption */}
              <div>
                <label className="text-sm font-medium text-muted-foreground mb-2 block">
                  {t("editDialog.caption", "Caption")}
                </label>
                <Textarea
                  value={editCaption}
                  onChange={(e) => setEditCaption(e.target.value)}
                  placeholder={t("editDialog.placeholder", "Write your caption...")}
                  rows={4}
                />
              </div>

              {/* Schedule */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-sm font-medium text-muted-foreground mb-2 block">
                    {t("editDialog.date", "Date")}
                  </label>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        className={cn(
                          "w-full justify-start text-start font-normal",
                          !editScheduledDate && "text-muted-foreground"
                        )}
                      >
                        <CalendarIcon className="me-2 h-4 w-4" />
                        {editScheduledDate ? format(editScheduledDate, "PPP") : t("editDialog.pickDate", "Pick a date")}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <Calendar
                        mode="single"
                        selected={editScheduledDate}
                        onSelect={setEditScheduledDate}
                        disabled={(date) => date < new Date()}
                        initialFocus
                      />
                    </PopoverContent>
                  </Popover>
                </div>
                <div>
                  <label className="text-sm font-medium text-muted-foreground mb-2 block">
                    {t("editDialog.time", "Time")}
                  </label>
                  <Input
                    type="time"
                    value={editScheduledTime}
                    onChange={(e) => setEditScheduledTime(e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setEditPost(null)}>
              {t("common:cancel", "Cancel")}
            </Button>
            <Button onClick={handleSaveEdit} disabled={isSaving}>
              {isSaving ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin me-2" />
                  {t("common:saving", "Saving...")}
                </>
              ) : (
                t("common:saveChanges", "Save Changes")
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel Confirmation Dialog */}
      <AlertDialog open={!!cancelPost} onOpenChange={(open) => !open && setCancelPost(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("cancelDialog.title", "Cancel Scheduled Post")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("cancelDialog.desc", "Are you sure you want to cancel this scheduled post? This action cannot be undone. The post will be permanently removed.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isCancelling}>{t("cancelDialog.keepPost", "Keep Post")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleCancelPost}
              disabled={isCancelling}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isCancelling ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin me-2" />
                  {t("cancelDialog.cancelling", "Cancelling...")}
                </>
              ) : (
                t("cancelDialog.cancelButton", "Cancel Post")
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* Bulk Cancel Confirmation Dialog */}
      <AlertDialog open={showBulkCancelDialog} onOpenChange={setShowBulkCancelDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("bulk.cancelTitle", "Cancel {{count}} Scheduled Posts", { count: selectedPostIds.size })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("bulk.cancelDesc", "Are you sure you want to cancel {{count}} scheduled post(s)? This action cannot be undone. All selected posts will be permanently removed.", { count: selectedPostIds.size })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isBulkCancelling}>{t("bulk.keepPosts", "Keep Posts")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleBulkCancel}
              disabled={isBulkCancelling}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {isBulkCancelling ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin me-2" />
                  {t("bulk.cancelling", "Cancelling...")}
                </>
              ) : (
                t("bulk.cancelButton", "Cancel {{count}} Posts", { count: selectedPostIds.size })
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bulk Reschedule Dialog */}
      <Dialog open={showBulkRescheduleDialog} onOpenChange={setShowBulkRescheduleDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("bulk.rescheduleTitle", "Reschedule {{count}} Posts", { count: selectedPostIds.size })}</DialogTitle>
            <DialogDescription>
              {t("bulk.rescheduleDesc", "Set a new date and time for all selected posts.")}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="text-sm font-medium text-muted-foreground mb-2 block">
                  {t("editDialog.date", "Date")}
                </label>
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant="outline"
                      className={cn(
                        "w-full justify-start text-start font-normal",
                        !bulkScheduledDate && "text-muted-foreground"
                      )}
                    >
                      <CalendarIcon className="me-2 h-4 w-4" />
                      {bulkScheduledDate ? format(bulkScheduledDate, "PPP") : t("editDialog.pickDate", "Pick a date")}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <Calendar
                      mode="single"
                      selected={bulkScheduledDate}
                      onSelect={setBulkScheduledDate}
                      disabled={(date) => date < new Date()}
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>
              </div>
              <div>
                <label className="text-sm font-medium text-muted-foreground mb-2 block">
                  {t("editDialog.time", "Time")}
                </label>
                <Input
                  type="time"
                  value={bulkScheduledTime}
                  onChange={(e) => setBulkScheduledTime(e.target.value)}
                />
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRescheduleDialog(false)}>
              {t("common:cancel", "Cancel")}
            </Button>
            <Button
              onClick={handleBulkReschedule}
              disabled={isBulkRescheduling || !bulkScheduledDate || !bulkScheduledTime}
            >
              {isBulkRescheduling ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin me-2" />
                  {t("bulk.rescheduling", "Rescheduling...")}
                </>
              ) : (
                t("bulk.rescheduleButton", "Reschedule {{count}} Posts", { count: selectedPostIds.size })
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {rescheduleEntry?.kind === "whatsapp" && (
        <RescheduleWhatsAppDialog
          key={rescheduleEntry.id}
          open
          recipientLabel={rescheduleEntry.model.recipientLabel}
          scheduledAt={rescheduleEntry.model.scheduledAt}
          pending={rescheduleWhatsApp.isPending}
          onOpenChange={(open) => !open && setRescheduleId(null)}
          onConfirm={(scheduledAt) => {
            rescheduleWhatsApp.mutate({ id: rescheduleEntry.id, scheduledAt }, {
              onSuccess: () => {
                toast({ title: tInbox("scheduled.rescheduledToast", "Message rescheduled") });
                setRescheduleId(null);
              },
              onError: (error) => {
                const message = error instanceof Error ? error.message : t("toast.unknownError", "Unknown error");
                toast({
                  title: t("toast.rescheduleFailed", "Failed to reschedule"),
                  description: message === SCHEDULED_CHANGE_BLOCKED
                    ? tInbox("scheduled.changeBlocked", SCHEDULED_CHANGE_BLOCKED)
                    : message === SCHEDULED_RESCHEDULE_TOO_SOON
                      ? tInbox("scheduled.tooSoon", SCHEDULED_RESCHEDULE_TOO_SOON)
                      : message,
                  variant: "destructive",
                });
              },
            });
          }}
        />
      )}
      <CancelWhatsAppDialog
        open={cancelEntry?.kind === "whatsapp"}
        recipientLabel={cancelEntry?.kind === "whatsapp" ? cancelEntry.model.recipientLabel : ""}
        pending={cancelWhatsApp.isPending}
        onOpenChange={(open) => !open && setCancelWhatsAppId(null)}
        onConfirm={() => {
          if (cancelEntry?.kind !== "whatsapp") return;
          cancelWhatsApp.mutate(cancelEntry.id, {
            onSuccess: () => {
              toast({ title: tInbox("scheduled.cancelledToast", "Scheduled message cancelled") });
              setCancelWhatsAppId(null);
            },
            onError: (error) => {
              const message = error instanceof Error ? error.message : t("toast.unknownError", "Unknown error");
              toast({
                title: t("toast.cancelFailed", "Cancel failed"),
                description: message === SCHEDULED_CANCEL_BLOCKED
                  ? tInbox("scheduled.cancelTooLate", SCHEDULED_CANCEL_BLOCKED)
                  : message,
                variant: "destructive",
              });
            },
          });
        }}
      />

      {/* Media Lightbox */}
      <MediaLightboxDialog
        open={lightbox !== null}
        onOpenChange={(o) => !o && setLightbox(null)}
        items={lightbox?.items ?? []}
        initialIndex={lightbox?.index ?? 0}
      />
    </>
  );
}
