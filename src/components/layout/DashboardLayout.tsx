import { Fragment, Suspense, useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, Outlet, matchPath, useLocation, useNavigate } from "react-router-dom";
import { ChevronDown, Crown, Loader2, LogOut, Shield } from "lucide-react";
import { useScheduledPostCount } from "@/hooks/usePosts";
import { useAuth } from "@/hooks/useAuth";
import { useUserRole } from "@/hooks/useUserRole";
import { useSubscription } from "@/hooks/useSubscription";
import { usePublishing } from "@/contexts/PublishingContext";
import { useFeatureFlags } from "@/hooks/useFeatureFlags";
import { useBrandScopedAccounts } from "@/hooks/useBrandProfile";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ThemeToggle } from "@/components/ThemeToggle";
import { LanguageToggle } from "@/components/LanguageToggle";
import { NotificationBell } from "@/components/NotificationBell";
import { CreditBalanceIndicator } from "@/components/CreditBalanceIndicator";
import { PublishingStatusWidget } from "@/components/PublishingStatusWidget";
import { AppFooter } from "@/components/layout/AppFooter";
import { BrandSelector } from "@/components/layout/BrandSelector";
import { RailShell } from "@/components/layout/RailShell";
import { ShellChromeProvider } from "@/components/layout/ShellChromeContext";
import { ShellInstantMotionProvider } from "@/components/fx/shellMotion";
import { useShellChromeOptions, useShellNavigationGuard } from "@/components/layout/shellChromeHooks";
import {
  activePlatformOverviewWorkspaceId,
  resolveActiveNav,
  useAccountMenuSections,
  useNavTree,
  visibleNav,
  visibleSectionEntries,
} from "@/components/layout/navTree";

interface DashboardLayoutProps {
  children?: ReactNode;
  contentClassName?: string;
  noPadding?: boolean;
  hideFooter?: boolean;
  fullBleed?: boolean;
}

function DashboardLayoutInner({
  children,
  contentClassName,
  noPadding: propNoPadding,
  hideFooter: propHideFooter,
  fullBleed: propFullBleed,
}: DashboardLayoutProps) {
  const { t } = useTranslation("nav");
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const { signOut, profile } = useAuth();
  const { isAdmin } = useUserRole();
  const { planName, isPro, isBusiness, isFree } = useSubscription();
  const { publishingPosts, isPublishing } = usePublishing();
  const { flags, isLoading: flagsLoading } = useFeatureFlags();
  const {
    accounts: brandAccounts,
    accountsError,
    refetchAccounts,
    isError: brandError,
    refetchProfiles,
  } = useBrandScopedAccounts();
  const chromeOptions = useShellChromeOptions();
  const { interceptNavigation, guardLinkClick } = useShellNavigationGuard();

  const scheduledQuery = useScheduledPostCount();
  const scheduledCount = scheduledQuery.data;
  const scheduledCountUnavailable = scheduledQuery.isError && scheduledCount === undefined;
  const scheduledCountLabel = t("badge.scheduledCountUnavailable", "Couldn't load the scheduled count");

  const isCanvasRoute = Boolean(matchPath({ path: "/canvas", end: true }, location.pathname));
  const isWhatsAppRoute =
    Boolean(matchPath({ path: "/messaging/whatsapp", end: true }, location.pathname)) ||
    Boolean(matchPath({ path: "/messaging/whatsapp/*", end: false }, location.pathname));

  const noPadding = propNoPadding ?? chromeOptions.noPadding ?? (isCanvasRoute || isWhatsAppRoute);
  const hideFooter = propHideFooter ?? chromeOptions.hideFooter ?? (isCanvasRoute || isWhatsAppRoute);
  const fullBleed = propFullBleed ?? chromeOptions.fullBleed ?? isCanvasRoute;

  const connectedPlatforms = useMemo(
    () => new Set<string>(brandAccounts.map((account) => account.platform)),
    [brandAccounts],
  );

  const overviewWorkspaceId = activePlatformOverviewWorkspaceId(location.pathname);

  const navTree = useNavTree();
  const visibleTree = useMemo(
    () =>
      visibleNav(navTree, flags, {
        isAdmin,
        flagsLoading,
        connectedPlatforms,
        activeWorkspaceId: overviewWorkspaceId,
        activePathname: location.pathname,
        activeSearch: location.search,
      }),
    [navTree, flags, isAdmin, flagsLoading, connectedPlatforms, overviewWorkspaceId, location.pathname, location.search],
  );

  const { workspaceId: activeWorkspaceId, activeEntryPath } = useMemo(
    () => resolveActiveNav(location.pathname, location.search, visibleTree),
    [location.pathname, location.search, visibleTree],
  );

  const rawAccountSections = useAccountMenuSections();
  const accountSections = useMemo(
    () => visibleSectionEntries(rawAccountSections, flags, { isAdmin, flagsLoading }),
    [rawAccountSections, flags, isAdmin, flagsLoading],
  );

  const handleLogout = async () => {
    setIsLoggingOut(true);
    await signOut();
    navigate("/");
  };

  const handleRetryScope = useCallback(() => {
    if (brandError) void refetchProfiles();
    if (accountsError) void refetchAccounts();
  }, [brandError, accountsError, refetchProfiles, refetchAccounts]);

  const userInitials = profile?.full_name
    ? profile.full_name.split(" ").map((n) => n[0]).join("").toUpperCase().slice(0, 2)
    : profile?.email?.slice(0, 2).toUpperCase() || "U";

  const isCanvasHiddenFromUsers = (path: string) =>
    path === "/canvas" && isAdmin && !flags.canvas;

  const secondaryUtilities = (
    <>
      <CreditBalanceIndicator />
      <ThemeToggle />
      <LanguageToggle />
    </>
  );

  const topBarTrailing = (
    <>
      <PublishingStatusWidget publishingPosts={publishingPosts} isPublishing={isPublishing} />
      {/* Secondary header controls stay collapsed below md (768px) so 600px tablets never overflow. */}
      <div className="hidden md:flex items-center gap-1.5 lg:gap-2">
        {secondaryUtilities}
      </div>
      <NotificationBell />

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="flex items-center gap-2 min-h-[44px] min-w-[44px] px-2 rounded-full shrink-0">
            <Avatar className="h-8 w-8">
              <AvatarImage src={profile?.avatar_url || ""} alt={profile?.full_name || t("header.user", "User")} referrerPolicy="no-referrer" />
              <AvatarFallback className="text-xs bg-secondary text-secondary-foreground font-semibold">{userInitials}</AvatarFallback>
            </Avatar>
            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground hidden md:block" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel className="font-normal">
            <div className="flex items-center gap-3">
              <Avatar className="h-10 w-10">
                <AvatarImage src={profile?.avatar_url || ""} alt={profile?.full_name || t("header.user", "User")} referrerPolicy="no-referrer" />
                <AvatarFallback className="text-sm bg-secondary text-secondary-foreground font-semibold">{userInitials}</AvatarFallback>
              </Avatar>
              <div className="flex flex-col space-y-1">
                <p className="text-sm font-medium">{profile?.full_name || t("header.user", "User")}</p>
                <p className="text-xs text-muted-foreground truncate max-w-[140px]">{profile?.email}</p>
                <Badge
                  variant={isAdmin || isPro || isBusiness ? "secondary" : "destructive"}
                  className={cn("text-[10px] px-1.5 py-0 h-4 w-fit font-semibold", !isAdmin && isFree && "cursor-pointer hover:bg-destructive/90")}
                  onClick={
                    !isAdmin && isFree
                      ? () => {
                          if (!interceptNavigation(() => navigate("/pricing"), "/pricing")) {
                            navigate("/pricing");
                          }
                        }
                      : undefined
                  }
                >
                  {isAdmin && <Shield className="h-2.5 w-2.5 me-0.5" />}
                  {!isAdmin && (isPro || isBusiness) && <Crown className="h-2.5 w-2.5 me-0.5" />}
                  {isAdmin ? t("badge.admin", "Admin") : (isFree ? t("badge.upgrade", "Upgrade") : planName)}
                </Badge>
              </div>
            </div>
          </DropdownMenuLabel>
          {accountSections.map((section) => (
            <Fragment key={section.id}>
              <DropdownMenuSeparator />
              {section.entries.map((item) => (
                <DropdownMenuItem key={item.path} asChild>
                  <Link
                    to={item.path}
                    onClick={(event) => guardLinkClick(event, () => navigate(item.path), undefined, item.path)}
                    className="flex items-center gap-2 cursor-pointer"
                  >
                    <item.icon className="h-4 w-4" />
                    {item.label}
                  </Link>
                </DropdownMenuItem>
              ))}
            </Fragment>
          ))}
          {isAdmin && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <Link
                  to="/admin"
                  onClick={(event) => guardLinkClick(event, () => navigate("/admin"), undefined, "/admin")}
                  className="flex items-center gap-2 cursor-pointer"
                >
                  <Shield className="h-4 w-4" />
                  {t("userMenu.adminDashboard", "Admin Dashboard")}
                </Link>
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={handleLogout} disabled={isLoggingOut} className="text-destructive focus:text-destructive cursor-pointer">
            {isLoggingOut ? <Loader2 className="h-4 w-4 me-2 animate-spin" /> : <LogOut className="h-4 w-4 me-2" />}
            {t("userMenu.logout", "Logout")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );

  const inContentFallback = (
    <div
      role="status"
      aria-label={t("header.loadingPage", "Loading page...")}
      className="flex flex-1 min-h-[240px] items-center justify-center"
    >
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden="true" />
    </div>
  );

  return (
    <RailShell
      visibleTree={visibleTree}
      activeWorkspaceId={activeWorkspaceId}
      activeEntryPath={activeEntryPath}
      connectedPlatforms={connectedPlatforms}
      accountFetchError={accountsError}
      onRetryAccounts={handleRetryScope}
      scheduledCount={scheduledCount}
      scheduledCountUnavailable={scheduledCountUnavailable}
      scheduledCountLabel={scheduledCountLabel}
      isCanvasHiddenFromUsers={isCanvasHiddenFromUsers}
      topBarLeading={<BrandSelector />}
      topBarTrailing={topBarTrailing}
      mobileDrawerControls={secondaryUtilities}
      footer={<AppFooter />}
      noPadding={noPadding}
      hideFooter={hideFooter}
      fullBleed={fullBleed}
      contentClassName={contentClassName}
    >
      <Suspense fallback={inContentFallback}>
        {children ?? <Outlet />}
      </Suspense>
    </RailShell>
  );
}

export function DashboardLayout(props: DashboardLayoutProps) {
  return (
    <ShellChromeProvider>
      {/* Everything under the shell — panel, rail, and the routed page — renders without
          the marketing fade/stagger, so a route change paints on commit. */}
      <ShellInstantMotionProvider value>
        <DashboardLayoutInner {...props} />
      </ShellInstantMotionProvider>
    </ShellChromeProvider>
  );
}
