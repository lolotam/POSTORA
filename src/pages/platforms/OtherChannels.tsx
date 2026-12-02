import { useCallback } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Plus, Send } from "lucide-react";
import { PlatformIcon, getPlatformName } from "@/components/PlatformIcon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { BlueskyConnectDialog } from "@/components/profiles/BlueskyConnectDialog";
import { useBrandScopedAccounts, useEnsureBrandProfileId } from "@/hooks/useBrandProfile";
import { useProfileOAuth } from "@/hooks/useProfileOAuth";
import { useToast } from "@/hooks/use-toast";
import type { Platform } from "@/lib/types";
import { BrandScopeStatus } from "@/pages/platforms/BrandScopeStatus";
import { PlatformAccountRow } from "@/pages/platforms/PlatformAccountRow";
import { OTHER_CHANNEL_PLATFORMS } from "@/pages/platforms/platformOverviewModel";

export default function OtherChannels() {
  const { t } = useTranslation("nav");
  const { toast } = useToast();
  const {
    accounts: brandAccounts,
    activeProfile,
    activeProfileId,
    isError: brandError,
    isResolved: brandResolved,
    accountsLoading,
    accountsError,
    refetchProfiles,
    refetchAccounts,
  } = useBrandScopedAccounts();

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
    blueskyDialogData,
    handleConnectPlatform,
    handleReconnectPlatform,
    handleBlueskyConnect,
    handleBlueskyOAuthConnect,
    clearBlueskyDialog,
  } = useProfileOAuth();

  const scopeError = brandError || accountsError;
  const scopeReady = brandResolved && !accountsLoading && !accountsError;
  const actionsDisabled = !scopeReady || isResolvingProfile;

  const handleRetryScope = () => {
    if (brandError) void refetchProfiles();
    if (accountsError) void refetchAccounts();
  };

  const onConnect = async (platform: Platform) => {
    if (!scopeReady) return;
    const profileId = await resolveProfileId();
    if (!profileId) return;
    handleConnectPlatform(profileId, platform);
  };

  const onReconnect = async (
    platform: Platform,
    socialAccountId: string,
    rowProfileId: string | null,
  ) => {
    if (!scopeReady) return;
    const profileId = rowProfileId ?? (await resolveProfileId());
    if (!profileId) return;
    handleReconnectPlatform(profileId, platform, socialAccountId);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl md:text-3xl font-bold tracking-tight">
              {t("sidebar.otherChannels", "Other Channels")}
            </h1>
            {activeProfile && (
              <Badge variant="secondary" className="text-xs">
                {activeProfile.name}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground mt-1">
            {t("otherChannels.subtitle", "Manage your Pinterest, LinkedIn, X, Bluesky, and Reddit connections.")}
          </p>
        </div>

        <Button asChild className="min-h-[44px] w-fit">
          <Link to="/post">
            <Send className="h-4 w-4 me-2" aria-hidden="true" />
            {t("common:createPost", "Create Post")}
          </Link>
        </Button>
      </div>

      {!scopeReady ? (
        <BrandScopeStatus isError={scopeError} onRetry={handleRetryScope} />
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {OTHER_CHANNEL_PLATFORMS.map((platform) => {
          const channelName = getPlatformName(platform);
          const channelAccounts = scopeReady
            ? brandAccounts.filter((account) => account.platform === platform)
            : [];
          const buttonDisabled = actionsDisabled || connectingPlatform === platform;

          return (
            <Card key={platform}>
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="h-10 w-10 rounded-lg border border-border bg-muted flex items-center justify-center shrink-0">
                      <PlatformIcon platform={platform} size="md" />
                    </div>
                    <div className="min-w-0">
                      <CardTitle className="text-base truncate">{channelName}</CardTitle>
                      <CardDescription>
                        {scopeReady
                          ? t("otherChannels.connectedCount", "{{count}} connected", {
                              count: channelAccounts.length,
                            })
                          : scopeError
                            ? t("platforms.loadErrorShort", "Unavailable until retry")
                            : t("platforms.loadingAccounts", "Loading brand accounts...")}
                      </CardDescription>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onConnect(platform)}
                      disabled={buttonDisabled}
                      className="min-h-[44px]"
                    >
                      <Plus className="h-4 w-4 me-1.5" aria-hidden="true" />
                      {t("common:connect", "Connect")}
                    </Button>
                    <Button variant="secondary" size="sm" asChild className="min-h-[44px]">
                      <Link to="/post">{t("common:create", "Create")}</Link>
                    </Button>
                  </div>
                </div>
              </CardHeader>

              <CardContent className="space-y-2">
                {!scopeReady ? (
                  <p className="text-xs text-muted-foreground">
                    {scopeError
                      ? t("platforms.loadErrorShort", "Unavailable until retry")
                      : t("platforms.loadingAccounts", "Loading brand accounts...")}
                  </p>
                ) : channelAccounts.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("otherChannels.empty", "No {{platform}} accounts connected in this brand.", {
                      platform: channelName,
                    })}
                  </p>
                ) : (
                  channelAccounts.map((account) => (
                    <PlatformAccountRow
                      key={account.id}
                      account={account}
                      onReconnect={(id, rowProfileId) => onReconnect(platform, id, rowProfileId)}
                      reconnectDisabled={buttonDisabled}
                      hideHealthyReconnect
                    />
                  ))
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>

      <BlueskyConnectDialog
        open={!!blueskyDialogData}
        onOpenChange={(open) => { if (!open) clearBlueskyDialog(); }}
        onConnect={async (handle, appPassword) => {
          if (blueskyDialogData) await handleBlueskyConnect(blueskyDialogData.profileId, handle, appPassword);
        }}
        onOAuthConnect={async (handle) => {
          if (blueskyDialogData) await handleBlueskyOAuthConnect(blueskyDialogData.profileId, handle);
        }}
        isConnecting={connectingPlatform === "bluesky"}
      />
    </div>
  );
}
