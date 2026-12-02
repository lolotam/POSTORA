import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router-dom";
import {
  EyeOff,
  Menu,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  X,
} from "lucide-react";
import { Logo } from "@/components/Logo";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { NavEntry, NavWorkspace } from "@/components/layout/navTree";

export type ViewportMode = "phone" | "tablet" | "desktop";

const PHONE_MEDIA = "(max-width: 599px)";
const TABLET_MEDIA = "(min-width: 600px) and (max-width: 1023px)";

function readViewportMode(): ViewportMode {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "desktop";
  }
  if (window.matchMedia(PHONE_MEDIA).matches) return "phone";
  if (window.matchMedia(TABLET_MEDIA).matches) return "tablet";
  return "desktop";
}

function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(readViewportMode);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const phoneQuery = window.matchMedia(PHONE_MEDIA);
    const tabletQuery = window.matchMedia(TABLET_MEDIA);
    const update = () => setMode(readViewportMode());

    update();
    phoneQuery.addEventListener("change", update);
    tabletQuery.addEventListener("change", update);
    return () => {
      phoneQuery.removeEventListener("change", update);
      tabletQuery.removeEventListener("change", update);
    };
  }, []);

  return mode;
}

export function ScheduledCountBadge({
  count,
  unavailable,
  label,
  className,
}: {
  count: number | undefined;
  unavailable: boolean;
  label: string;
  className?: string;
}) {
  if (unavailable) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              role="img"
              aria-label={label}
              className={cn(
                "inline-flex h-4 w-4 items-center justify-center rounded-full bg-muted text-[10px] font-bold text-muted-foreground",
                className,
              )}
            >
              !
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <p className="text-xs">{label}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  if (count === undefined || count <= 0) return null;

  return (
    <span className={cn("font-mono text-[11px] tabular-nums text-muted-foreground", className)}>
      {count}
    </span>
  );
}

export interface RailShellProps {
  visibleTree: NavWorkspace[];
  /** Workspace owning the current URL (for `aria-current="true"` on the rail/bar). */
  activeWorkspaceId: string;
  /** Entry path matching the current URL (for `aria-current="page"` on the panel link), or `null`. */
  activeEntryPath: string | null;
  /** Platforms connected under the current brand, used to prioritize phone bottom bar slots. */
  connectedPlatforms?: ReadonlySet<string>;
  scheduledCount: number | undefined;
  scheduledCountUnavailable: boolean;
  scheduledCountLabel: string;
  isCanvasHiddenFromUsers: (path: string) => boolean;
  topBarLeading?: ReactNode;
  topBarTrailing?: ReactNode;
  footer?: ReactNode;
  noPadding?: boolean;
  hideFooter?: boolean;
  fullBleed?: boolean;
  contentClassName?: string;
  children: ReactNode;
}

export function RailShell({
  visibleTree,
  activeWorkspaceId,
  activeEntryPath,
  connectedPlatforms,
  scheduledCount,
  scheduledCountUnavailable,
  scheduledCountLabel,
  isCanvasHiddenFromUsers,
  topBarLeading,
  topBarTrailing,
  footer,
  noPadding = false,
  hideFooter = false,
  fullBleed = false,
  contentClassName,
  children,
}: RailShellProps) {
  const { t } = useTranslation("nav");
  const navigate = useNavigate();
  const viewportMode = useViewportMode();

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(activeWorkspaceId);
  const [desktopPanelOpen, setDesktopPanelOpen] = useState(true);
  const [tabletPanelOpen, setTabletPanelOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);

  // Sync the displayed workspace panel whenever navigation changes the route's workspace.
  useEffect(() => {
    setSelectedWorkspaceId(activeWorkspaceId);
    setTabletPanelOpen(false);
    setMobileDrawerOpen(false);
  }, [activeWorkspaceId, activeEntryPath]);

  // Global Ctrl+K / Cmd+K shortcut for the page finder.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setFinderOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const resolvedWorkspace = useMemo(() => {
    return (
      visibleTree.find((ws) => ws.id === selectedWorkspaceId) ??
      visibleTree.find((ws) => ws.id === activeWorkspaceId) ??
      visibleTree[0]
    );
  }, [visibleTree, selectedWorkspaceId, activeWorkspaceId]);

  // Phone bottom bar: All, up to 3 connected (or visible) platform workspaces, then More.
  const phoneBarWorkspaces = useMemo(() => {
    const allWs = visibleTree.find((ws) => ws.id === "all");
    const platformWorkspaces = visibleTree.filter((ws) => Boolean(ws.platform));
    const prioritized = [...platformWorkspaces].sort((a, b) => {
      const aConnected = a.platform && connectedPlatforms?.has(a.platform) ? 1 : 0;
      const bConnected = b.platform && connectedPlatforms?.has(b.platform) ? 1 : 0;
      return bConnected - aConnected;
    });
    return {
      allWs,
      platforms: prioritized.slice(0, 3),
    };
  }, [visibleTree, connectedPlatforms]);

  const handleRailWorkspaceClick = (workspaceId: string) => {
    if (viewportMode === "tablet") {
      if (tabletPanelOpen && selectedWorkspaceId === workspaceId) {
        setTabletPanelOpen(false);
        return;
      }
      setSelectedWorkspaceId(workspaceId);
      setTabletPanelOpen(true);
      return;
    }

    setSelectedWorkspaceId(workspaceId);
    setDesktopPanelOpen(true);
  };

  const handlePhoneWorkspaceClick = (workspaceId: string) => {
    setSelectedWorkspaceId(workspaceId);
    setMobileDrawerOpen(true);
  };

  const handleSelectFinderEntry = (entry: NavEntry) => {
    setFinderOpen(false);
    if (entry.external) {
      window.open(entry.path, "_blank", "noopener,noreferrer");
      return;
    }
    navigate(entry.path);
  };

  const entryItemClass = (active: boolean) =>
    cn(
      "flex items-center gap-2.5 min-h-[44px] px-2.5 rounded-lg text-sm font-medium transition-colors",
      active
        ? "bg-sidebar-accent text-sidebar-accent-foreground"
        : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
    );

  const hiddenBadge = (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="ms-auto flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-400 cursor-help">
            <EyeOff className="h-2.5 w-2.5" aria-hidden="true" />
            {t("badge.hidden", "Hidden")}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-[200px]">
          <p className="text-xs">
            {t("badge.hiddenTooltip", "This feature is currently disabled globally. Only admins can see it.")}
          </p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );

  const renderPanelEntry = (entry: NavEntry, onNavigate?: () => void) => {
    if (entry.external) {
      return (
        <a
          key={entry.path}
          href={entry.path}
          target="_blank"
          rel="noopener noreferrer"
          onClick={onNavigate}
          className={entryItemClass(false)}
        >
          <entry.icon className="h-4 w-4 shrink-0" />
          <span className="flex-1 truncate">{entry.label}</span>
        </a>
      );
    }

    const active = activeEntryPath === entry.path;
    const hidden = isCanvasHiddenFromUsers(entry.path);
    return (
      <Link
        key={entry.path}
        to={entry.path}
        onClick={onNavigate}
        aria-current={active ? "page" : undefined}
        className={cn(entryItemClass(active), hidden && "border border-dashed border-amber-500/50")}
      >
        <entry.icon className="h-4 w-4 shrink-0" />
        <span className="flex-1 truncate">{entry.label}</span>
        {hidden && hiddenBadge}
        {entry.path === "/scheduled" && (
          <ScheduledCountBadge
            count={scheduledCount}
            unavailable={scheduledCountUnavailable}
            label={scheduledCountLabel}
          />
        )}
      </Link>
    );
  };

  const renderPanelContent = (onNavigate?: () => void) => {
    if (!resolvedWorkspace) return null;
    return (
      <nav aria-label={resolvedWorkspace.label} className="flex-1 overflow-y-auto px-3 pb-4 pt-2">
        <div className="flex flex-col gap-3">
          {resolvedWorkspace.sections.map((section) => (
            <section key={section.id} aria-labelledby={`nav-section-${section.id}`}>
              <h2
                id={`nav-section-${section.id}`}
                className="px-2.5 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground text-start"
              >
                {section.label}
              </h2>
              <div className="flex flex-col gap-0.5">
                {section.entries.map((entry) => renderPanelEntry(entry, onNavigate))}
              </div>
            </section>
          ))}
        </div>
      </nav>
    );
  };

  return (
    <div
      style={{ "--shell-topbar-h": "3.5rem" } as CSSProperties}
      className={cn(
        "min-h-screen w-full bg-background flex overflow-x-clip",
        "[--shell-bottombar-h:calc(4rem+env(safe-area-inset-bottom,0px))] min-[600px]:[--shell-bottombar-h:0px]",
      )}
    >
      {/* Inline-start workspace rail for tablet & desktop (>= 600px) */}
      {viewportMode !== "phone" && (
        <aside
          aria-label={t("rail.ariaLabel", "Workspaces")}
          className="hidden min-[600px]:flex w-[84px] shrink-0 flex-col items-center border-e border-sidebar-border bg-sidebar sticky top-0 h-screen"
        >
          <Link to="/" className="flex items-center justify-center h-14 w-full shrink-0">
            <Logo size="sm" showText={false} />
          </Link>

          <nav
            aria-label={t("rail.workspacesNav", "Workspace switcher")}
            className="flex-1 w-full overflow-y-auto px-1.5 py-2 flex flex-col items-center gap-1"
          >
            {visibleTree.map((ws) => {
              const isCurrent = ws.id === activeWorkspaceId;
              const isSelected = ws.id === resolvedWorkspace?.id;
              return (
                <button
                  key={ws.id}
                  type="button"
                  onClick={() => handleRailWorkspaceClick(ws.id)}
                  aria-current={isCurrent ? "true" : undefined}
                  aria-pressed={isSelected}
                  className={cn(
                    "min-h-[44px] min-w-[44px] w-full rounded-xl px-1 py-1.5 flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors",
                    isSelected
                      ? "bg-sidebar-accent text-sidebar-accent-foreground"
                      : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                  )}
                >
                  <ws.icon className="h-5 w-5 shrink-0" />
                  <span className="w-full truncate text-center leading-tight">{ws.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="w-full p-2 border-t border-sidebar-border flex justify-center">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setFinderOpen(true)}
              aria-label={t("finder.open", "Open quick page finder")}
              className="min-h-[44px] min-w-[44px] text-muted-foreground hover:text-foreground"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </aside>
      )}

      {/* Desktop inline workspace panel (>= 1024px) */}
      {viewportMode === "desktop" && desktopPanelOpen && resolvedWorkspace && (
        <aside
          aria-label={t("panel.ariaLabel", "Workspace navigation")}
          className="hidden lg:flex w-[272px] shrink-0 flex-col border-e border-sidebar-border bg-sidebar sticky top-0 h-screen"
        >
          <div className="flex h-14 items-center justify-between gap-2 px-4 border-b border-sidebar-border shrink-0">
            <span className="font-semibold text-sm truncate">{resolvedWorkspace.label}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setDesktopPanelOpen(false)}
              aria-label={t("panel.hide", "Hide navigation panel")}
              aria-expanded={desktopPanelOpen}
              className="min-h-[44px] min-w-[44px] text-muted-foreground"
            >
              <PanelLeftClose className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
            </Button>
          </div>
          {renderPanelContent()}
        </aside>
      )}

      {/* Tablet floating workspace panel (600px - 1023px) */}
      {viewportMode === "tablet" && tabletPanelOpen && resolvedWorkspace && (
        <>
          <div
            aria-hidden="true"
            onClick={() => setTabletPanelOpen(false)}
            className="fixed inset-0 z-30 bg-black/40"
          />
          <aside
            aria-label={t("panel.ariaLabel", "Workspace navigation")}
            className="fixed inset-y-0 start-[84px] z-40 flex w-[272px] flex-col border-e border-sidebar-border bg-sidebar shadow-lg"
          >
            <div className="flex h-14 items-center justify-between gap-2 px-4 border-b border-sidebar-border shrink-0">
              <span className="font-semibold text-sm truncate">{resolvedWorkspace.label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => setTabletPanelOpen(false)}
                aria-label={t("panel.hide", "Hide navigation panel")}
                className="min-h-[44px] min-w-[44px] text-muted-foreground"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
            {renderPanelContent(() => setTabletPanelOpen(false))}
          </aside>
        </>
      )}

      {/* Phone inline-start drawer (< 600px) */}
      {viewportMode === "phone" && (
        <Sheet open={mobileDrawerOpen} onOpenChange={setMobileDrawerOpen}>
          <SheetContent
            side="start"
            className="w-[300px] max-w-[85vw] p-0 flex flex-col bg-sidebar"
          >
            <div className="flex h-14 items-center gap-2 px-4 border-b border-sidebar-border shrink-0">
              <SheetTitle className="text-base truncate">
                {resolvedWorkspace?.label ?? t("sidebar.all", "All")}
              </SheetTitle>
              <SheetDescription className="sr-only">
                {t("panel.ariaLabel", "Workspace navigation")}
              </SheetDescription>
            </div>

            <div className="border-b border-sidebar-border p-2">
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("rail.workspacesNav", "Workspace switcher")}>
                {visibleTree.map((ws) => {
                  const isSelected = ws.id === resolvedWorkspace?.id;
                  return (
                    <button
                      key={ws.id}
                      type="button"
                      onClick={() => setSelectedWorkspaceId(ws.id)}
                      aria-pressed={isSelected}
                      className={cn(
                        "min-h-[44px] min-w-[44px] inline-flex items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors",
                        isSelected
                          ? "bg-sidebar-accent text-sidebar-accent-foreground"
                          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground",
                      )}
                    >
                      <ws.icon className="h-4 w-4 shrink-0" />
                      <span>{ws.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {renderPanelContent(() => setMobileDrawerOpen(false))}
          </SheetContent>
        </Sheet>
      )}

      {/* Main viewport column */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="app-topnav sticky top-0 z-40 border-b border-border bg-background">
          <div className="flex h-14 items-center gap-1.5 sm:gap-2 px-2 sm:px-3 md:px-6 min-w-0">
            {viewportMode === "phone" && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="min-h-[44px] min-w-[44px]"
                  aria-label={mobileDrawerOpen ? t("header.closeMenu", "Close menu") : t("header.openMenu", "Open menu")}
                  aria-expanded={mobileDrawerOpen}
                  onClick={() => setMobileDrawerOpen((prev) => !prev)}
                >
                  {mobileDrawerOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
                </Button>
                <Link to="/" className="flex items-center shrink-0">
                  <Logo size="sm" showText={false} />
                </Link>
              </>
            )}

            {viewportMode === "desktop" && !desktopPanelOpen && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => setDesktopPanelOpen(true)}
                aria-label={t("panel.show", "Show navigation panel")}
                aria-expanded={desktopPanelOpen}
                className="min-h-[44px] min-w-[44px] text-muted-foreground shrink-0"
              >
                <PanelLeftOpen className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
              </Button>
            )}

            {topBarLeading}

            <div className="flex items-center gap-1 sm:gap-1.5 md:gap-2 ms-auto shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFinderOpen(true)}
                aria-label={t("finder.buttonAria", "Search pages")}
                className="min-h-[44px] min-w-[44px] gap-1.5 px-2.5 text-muted-foreground"
              >
                <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden md:inline text-xs">{t("finder.searchLabel", "Jump to…")}</span>
                <kbd className="hidden md:inline-flex items-center rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-mono">
                  Ctrl+K
                </kbd>
              </Button>
              {topBarTrailing}
            </div>
          </div>
        </header>

        <main
          className={cn(
            "app-main flex-1 min-w-0 flex flex-col",
            fullBleed && "h-[calc(100vh-var(--shell-topbar-h,3.5rem)-var(--shell-bottombar-h,0px))] supports-[height:100dvh]:h-[calc(100dvh-var(--shell-topbar-h,3.5rem)-var(--shell-bottombar-h,0px))] overflow-hidden",
            !fullBleed && hideFooter && "pb-[var(--shell-bottombar-h,0px)]",
          )}
        >
          <div
            className={cn(
              noPadding
                ? "w-full flex-1 min-h-0 flex flex-col p-0"
                : "p-4 md:p-6 lg:p-8 2xl:p-10 w-full max-w-7xl mx-auto",
              contentClassName,
            )}
          >
            {children}
          </div>
        </main>

        {!hideFooter && (
          <div className="pb-[var(--shell-bottombar-h,0px)]">
            {footer}
          </div>
        )}
      </div>

      {/* Phone bottom bar (< 600px): All, up to 3 connected platforms, More */}
      {viewportMode === "phone" && (
        <nav
          aria-label={t("mobileBar.ariaLabel", "Mobile navigation")}
          className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-border bg-background h-[calc(4rem+env(safe-area-inset-bottom,0px))] pb-[env(safe-area-inset-bottom,0px)] px-1"
        >
          {phoneBarWorkspaces.allWs && (
            <button
              type="button"
              onClick={() => handlePhoneWorkspaceClick(phoneBarWorkspaces.allWs!.id)}
              aria-current={activeWorkspaceId === phoneBarWorkspaces.allWs.id ? "true" : undefined}
              className={cn(
                "min-h-[44px] min-w-[44px] flex-1 flex flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-medium transition-colors",
                activeWorkspaceId === phoneBarWorkspaces.allWs.id
                  ? "text-foreground"
                  : "text-muted-foreground",
              )}
            >
              <phoneBarWorkspaces.allWs.icon className="h-5 w-5 shrink-0" />
              <span className="truncate max-w-full">{phoneBarWorkspaces.allWs.label}</span>
            </button>
          )}

          {phoneBarWorkspaces.platforms.map((ws) => {
            const isCurrent = activeWorkspaceId === ws.id;
            return (
              <button
                key={ws.id}
                type="button"
                onClick={() => handlePhoneWorkspaceClick(ws.id)}
                aria-current={isCurrent ? "true" : undefined}
                className={cn(
                  "min-h-[44px] min-w-[44px] flex-1 flex flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-medium transition-colors",
                  isCurrent ? "text-foreground" : "text-muted-foreground",
                )}
              >
                <ws.icon className="h-5 w-5 shrink-0" />
                <span className="truncate max-w-full">{ws.label}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            className="min-h-[44px] min-w-[44px] flex-1 flex flex-col items-center justify-center gap-0.5 rounded-lg px-1 text-[11px] font-medium text-muted-foreground transition-colors"
          >
            <MoreHorizontal className="h-5 w-5 shrink-0" aria-hidden="true" />
            <span>{t("mobileBar.more", "More")}</span>
          </button>
        </nav>
      )}

      {/* Ctrl+K quick page finder */}
      <CommandDialog open={finderOpen} onOpenChange={setFinderOpen}>
        <DialogTitle className="sr-only">
          {t("finder.title", "Quick page finder")}
        </DialogTitle>
        <DialogDescription className="sr-only">
          {t("finder.description", "Search and jump to any navigation page.")}
        </DialogDescription>
        <CommandInput placeholder={t("finder.placeholder", "Jump to a page...")} />
        <CommandList>
          <CommandEmpty>{t("finder.empty", "No matching pages found.")}</CommandEmpty>
          {visibleTree.map((ws) => (
            <CommandGroup key={ws.id} heading={ws.label}>
              {ws.sections.flatMap((section) =>
                section.entries.map((entry) => (
                  <CommandItem
                    key={`${ws.id}:${entry.path}`}
                    value={`${ws.label} ${section.label} ${entry.label} ${entry.path}`}
                    onSelect={() => handleSelectFinderEntry(entry)}
                    className="gap-2"
                  >
                    <entry.icon className="h-4 w-4 shrink-0" />
                    <span className="flex-1 truncate">{entry.label}</span>
                    <span className="text-xs text-muted-foreground">{section.label}</span>
                  </CommandItem>
                )),
              )}
            </CommandGroup>
          ))}
        </CommandList>
      </CommandDialog>
    </div>
  );
}
