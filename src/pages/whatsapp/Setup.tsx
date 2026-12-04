import { useCallback, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { AlertTriangle, Loader2, Settings2 } from "lucide-react";
import {
  Link,
  UNSAFE_DataRouterContext,
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { useTranslation } from "react-i18next";
import { WebhookManager } from "@/components/messaging/WebhookManager";
import { WhatsAppDiagnostics } from "@/components/messaging/WhatsAppDiagnostics";
import { WhatsAppSetup } from "@/components/messaging/WhatsAppSetup";
import { BringOverSetupBanner } from "@/components/messaging/BringOverSetupBanner";
import { UndeliveredStoreOrdersBanner } from "@/components/dashboard/UndeliveredStoreOrdersBanner";
import { WhatsAppPageHeader } from "@/components/whatsapp/WhatsAppPageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useMessagingAccounts, type MessagingAccount } from "@/hooks/useMessaging";
import { useWhatsAppDisconnect } from "@/hooks/useWhatsAppConnect";

const TABS = ["connect", "webhooks", "diagnostics"] as const;
type SetupTab = (typeof TABS)[number];

function isSetupTab(value: string | null): value is SetupTab {
  return TABS.includes((value ?? "") as SetupTab);
}

type LiveRouterLocation = {
  pathname: string;
  search: string;
  hash: string;
  state: unknown;
};

/** Strips a router basename prefix on path boundaries, returning null when outside it. */
function stripRouterBasename(pathname: string, basename: string): string | null {
  const trimmed = basename.trim();
  if (!trimmed || trimmed === "/") return pathname;
  const normalized = (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/+$/, "");
  if (!normalized) return pathname;
  if (!pathname.toLowerCase().startsWith(normalized.toLowerCase())) return null;
  const rest = pathname.slice(normalized.length);
  if (rest && !rest.startsWith("/")) return null;
  return rest || "/";
}

function isLocationLike(value: unknown): value is LiveRouterLocation {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.pathname === "string" &&
    typeof candidate.search === "string" &&
    typeof candidate.hash === "string"
  );
}

function readNavigatorLocation(navigator: unknown): LiveRouterLocation | null {
  if (typeof navigator !== "object" || navigator === null || !("location" in navigator)) {
    return null;
  }
  const candidate = (navigator as { location: unknown }).location;
  if (!isLocationLike(candidate)) return null;
  return {
    pathname: candidate.pathname,
    search: candidate.search,
    hash: candidate.hash,
    state: "state" in candidate ? candidate.state : null,
  };
}

/** Millis since the account was last (re)connected, 0 when the row carries no dates. */
function lastConnectedMs(account: MessagingAccount): number {
  const connected = Date.parse(account.connected_at ?? "");
  if (Number.isFinite(connected)) return connected;
  const updated = Date.parse(account.updated_at ?? "");
  return Number.isFinite(updated) ? updated : 0;
}

export default function Setup() {
  const { t } = useTranslation("whatsapp");
  const {
    accounts,
    isLoading: accountsLoading,
    isError: accountsError = false,
    refetch: refetchAccounts,
  } = useMessagingAccounts();
  const location = useLocation();
  const navigate = useNavigate();
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const [searchParams] = useSearchParams();
  const { mutateAsync: disconnectForSwitch } = useWhatsAppDisconnect();
  const isMountedRef = useRef(true);
  const setupPathnameRef = useRef(location.pathname);
  const locationRef = useRef<LiveRouterLocation>({
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    state: location.state,
  });
  const navigateRef = useRef(navigate);
  const navigationContextRef = useRef(navigationContext);
  const dataRouterContextRef = useRef(dataRouterContext);

  useLayoutEffect(() => {
    setupPathnameRef.current = location.pathname;
    locationRef.current = {
      pathname: location.pathname,
      search: location.search,
      hash: location.hash,
      state: location.state,
    };
    navigateRef.current = navigate;
    navigationContextRef.current = navigationContext;
    dataRouterContextRef.current = dataRouterContext;
  });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const readSetupLiveLocation = useCallback((): LiveRouterLocation | null => {
    const dataContext = dataRouterContextRef.current;
    if (dataContext) {
      const navState = dataContext.router.state.navigation.state;
      // Replacing while a Data Router navigation is active aborts loaders and turns PUSH into REPLACE.
      if (navState === "loading" || navState === "submitting") return null;
    }

    const navContext = navigationContextRef.current;
    const rawLocation = dataContext
      ? dataContext.router.state.location
      : readNavigatorLocation(navContext?.navigator);
    if (!rawLocation) {
      return locationRef.current.pathname === setupPathnameRef.current ? locationRef.current : null;
    }

    const basename = dataContext?.basename || navContext?.basename || "/";
    const strippedPathname = stripRouterBasename(rawLocation.pathname, basename);
    if (strippedPathname === null || strippedPathname !== setupPathnameRef.current) return null;

    return {
      pathname: strippedPathname,
      search: rawLocation.search,
      hash: rawLocation.hash,
      state: rawLocation.state,
    };
  }, []);

  const replaceLiveLocationSearch = useCallback((liveLocation: LiveRouterLocation, nextParams: URLSearchParams) => {
    const nextSearch = nextParams.toString();
    navigateRef.current(
      {
        pathname: liveLocation.pathname,
        search: nextSearch ? `?${nextSearch}` : "",
        hash: liveLocation.hash,
      },
      { replace: true, state: liveLocation.state },
    );
  }, []);

  const handleSwitchDisconnect = useCallback(
    async (accountId: string) => {
      try {
        await disconnectForSwitch(accountId);
      } catch {
        // useWhatsAppDisconnect's onError already surfaces the failure toast.
        return;
      }
      if (!isMountedRef.current) return;
      // Read live navigator/router location rather than committed useSearchParams() so a
      // suspended React.startTransition navigation is never clobbered or overwritten.
      const liveLocation = readSetupLiveLocation();
      if (!liveLocation) return;

      const liveParams = new URLSearchParams(liveLocation.search);
      if (liveParams.get("account")?.trim() !== accountId) return;

      liveParams.delete("account");
      replaceLiveLocationSearch(liveLocation, liveParams);
    },
    [disconnectForSwitch, readSetupLiveLocation, replaceLiveLocationSearch],
  );
  const whatsappAccounts = accounts.filter((account) => account.platform === "whatsapp");
  const hasAccountParam = searchParams.has("account");
  const requestedAccountId = hasAccountParam ? (searchParams.get("account")?.trim() ?? "") : null;
  const requestedAccount =
    hasAccountParam && requestedAccountId
      ? whatsappAccounts.find((account) => account.id === requestedAccountId)
      : undefined;
  const explicitAccountBlank = hasAccountParam && requestedAccountId === "";
  const explicitAccountWaiting = hasAccountParam && !explicitAccountBlank && accountsLoading;
  const explicitAccountError =
    hasAccountParam && !explicitAccountBlank && !accountsLoading && accountsError;
  const explicitAccountMissing =
    hasAccountParam &&
    (explicitAccountBlank || (!accountsLoading && !accountsError && !requestedAccount));

  // When an explicit ?account=<id> was requested, target ONLY that number and never fall back
  // silently to another active number. Defaults apply only when no ?account= param was passed.
  const scopedAccounts = hasAccountParam && requestedAccount ? [requestedAccount] : whatsappAccounts;
  const primaryAccount = hasAccountParam
    ? requestedAccount
    : [...whatsappAccounts].sort((a, b) => lastConnectedMs(b) - lastConnectedMs(a))[0];
  const diagnosticsAccount = hasAccountParam ? requestedAccount : whatsappAccounts[0];

  // Kept in the URL so a tab stays linkable and survives a reload — the redirect from the
  // retired /webhooks route depends on it.
  const requested = searchParams.get("tab");
  const activeTab: SetupTab = isSetupTab(requested) ? requested : "connect";

  const selectTab = (tab: string) => {
    const liveLocation = readSetupLiveLocation();
    if (!liveLocation) return;

    const nextParams = new URLSearchParams(liveLocation.search);
    if (tab === "connect") nextParams.delete("tab");
    else nextParams.set("tab", tab);
    replaceLiveLocationSearch(liveLocation, nextParams);
  };

  return (
    <div className="space-y-6">
      <WhatsAppPageHeader
        icon={Settings2}
        title="Setup"
        description="Connect numbers, manage webhooks, and run diagnostics."
      />

      {explicitAccountWaiting ? (
        <Card role="status">
          <CardContent className="py-8 flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{t("setup.loadingAccount", "Loading WhatsApp account...")}</span>
          </CardContent>
        </Card>
      ) : explicitAccountError ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="py-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3 text-sm">
              <AlertTriangle className="h-5 w-5 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
              <p className="font-medium text-destructive">
                {t("setup.accountLookupFailed", "Could not verify the requested WhatsApp number. Please try again.")}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {refetchAccounts && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => { void refetchAccounts(); }}
                  className="min-h-[44px]"
                >
                  {t("common:retry", "Retry")}
                </Button>
              )}
              <Button asChild variant="outline" size="sm" className="min-h-[44px]">
                <Link to="/messaging/whatsapp/setup">{t("setup.viewAllSetup", "View all WhatsApp setup")}</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : explicitAccountMissing ? (
        <Card role="alert" className="border-destructive/40 bg-destructive/5">
          <CardContent className="py-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3 text-sm">
              <AlertTriangle className="h-5 w-5 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-medium text-destructive">
                  {t("setup.requestedAccountUnavailable", "The requested WhatsApp number is unavailable or no longer active.")}
                </p>
                <p className="text-muted-foreground">
                  {t("setup.requestedAccountUnavailableHint", "Open Setup without an account filter to manage active numbers or reconnect it.")}
                </p>
              </div>
            </div>
            <Button asChild variant="outline" size="sm" className="min-h-[44px] w-fit">
              <Link to="/messaging/whatsapp/setup">{t("setup.viewAllSetup", "View all WhatsApp setup")}</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Tabs value={activeTab} onValueChange={selectTab} className="space-y-6">
          <TabsList>
            <TabsTrigger value="connect">Connect</TabsTrigger>
            <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
            <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
          </TabsList>

          <TabsContent value="connect" className="space-y-6">
            <UndeliveredStoreOrdersBanner />
            {primaryAccount && (
              <BringOverSetupBanner
                activeAccount={{ id: primaryAccount.id, platform_username: primaryAccount.platform_username }}
              />
            )}
            <WhatsAppSetup
              key={hasAccountParam ? requestedAccountId : "all"}
              connectedAccounts={scopedAccounts}
              focusedAccountId={hasAccountParam ? (requestedAccount?.id ?? null) : null}
              onSwitchDisconnect={handleSwitchDisconnect}
            />
          </TabsContent>

          <TabsContent value="webhooks" className="space-y-4">
            {hasAccountParam && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {t("setup.webhooksGlobalNotice", "Webhooks apply to your whole WhatsApp workspace.")}
                </span>
                <Button asChild variant="link" size="sm" className="h-auto p-0 text-xs">
                  <Link to="/messaging/whatsapp/setup?tab=webhooks">
                    {t("setup.clearAccountFilter", "Clear account filter")}
                  </Link>
                </Button>
              </div>
            )}
            <WebhookManager />
          </TabsContent>

          <TabsContent value="diagnostics">
            {diagnosticsAccount
              ? (
                <WhatsAppDiagnostics
                  socialAccountId={diagnosticsAccount.id}
                  phoneNumberId={diagnosticsAccount.platform_user_id || ""}
                />
              )
              : (
                <Card>
                  <CardContent className="py-10 text-center text-sm text-muted-foreground">
                    Connect a WhatsApp number to run diagnostics against it.
                  </CardContent>
                </Card>
              )}
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
