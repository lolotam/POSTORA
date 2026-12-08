import { useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "@/hooks/use-toast";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  USER_OAUTH_PROVIDER_LABELS,
  type DeviceAttempt,
  type UserAiOAuthGateway,
  type UserOAuthCapabilityEntry,
  type UserOAuthProviderId,
} from "../application/ports";
import { DeviceCodeDialog } from "./DeviceCodeDialog";
import { PkcePasteDialog } from "./PkcePasteDialog";
import {
  useDisconnectUserAiOAuth,
  useFinishUserAiOAuth,
  useStartDeviceUserAiOAuth,
  useStartUserAiOAuth,
  useTestUserAiOAuth,
  useUserAiOAuthCapabilities,
} from "./useUserAiOAuth";
import { useUserOAuthErrorMessage } from "./userOAuthMessages";

function errorCodeOf(error: unknown): string | undefined {
  if (!error) return undefined;
  const withCode = error as { code?: unknown };
  if (typeof withCode.code === "string" && withCode.code.length > 0) return withCode.code;
  return error instanceof Error ? error.message : undefined;
}

export function AiProviderSignInList({
  oauthGateway,
  userId,
  onRedirect = (url: string) => window.location.assign(url),
}: {
  oauthGateway: UserAiOAuthGateway;
  userId: string;
  onRedirect?: (url: string) => void;
}) {
  const { t } = useTranslation("accounts");
  const describeError = useUserOAuthErrorMessage();
  const capabilities = useUserAiOAuthCapabilities(oauthGateway, userId);
  const start = useStartUserAiOAuth(oauthGateway);
  const finish = useFinishUserAiOAuth(oauthGateway, userId);
  const startDevice = useStartDeviceUserAiOAuth(oauthGateway);
  const disconnect = useDisconnectUserAiOAuth(oauthGateway, userId);
  const test = useTestUserAiOAuth(oauthGateway, userId);

  const [deviceModal, setDeviceModal] = useState<{
    provider: UserOAuthProviderId;
    attempt: DeviceAttempt;
    fallbackFlow: "pkce_paste" | null;
  } | null>(null);
  const [pasteModal, setPasteModal] = useState<{
    provider: UserOAuthProviderId;
    authorizeUrl: string;
    errorMessage: string | null;
  } | null>(null);

  const busy =
    start.isPending ||
    finish.isPending ||
    startDevice.isPending ||
    disconnect.isPending ||
    test.isPending;

  const openPasteFlow = async (provider: UserOAuthProviderId) => {
    const started = await start.mutateAsync(provider);
    setPasteModal({ provider, authorizeUrl: started.authorize_url, errorMessage: null });
  };

  const handleConnect = async (entry: UserOAuthCapabilityEntry) => {
    if (!entry.enabled || busy) return;
    try {
      if (entry.flow === "pkce_callback") {
        const started = await start.mutateAsync(entry.oauth_provider);
        onRedirect(started.authorize_url);
        return;
      }
      if (entry.flow === "pkce_paste") {
        await openPasteFlow(entry.oauth_provider);
        return;
      }
      const attempt = await startDevice.mutateAsync(entry.oauth_provider);
      setDeviceModal({
        provider: entry.oauth_provider,
        attempt,
        fallbackFlow: entry.fallback_flow,
      });
    } catch (error) {
      toast({
        title: t("aiProviders.signIn.toasts.startFailed", "Could not start sign-in"),
        description: describeError(errorCodeOf(error)),
        variant: "destructive",
      });
    }
  };

  const handleUsePasteFallback = async () => {
    const targetProvider = deviceModal?.provider;
    setDeviceModal(null);
    if (!targetProvider) return;
    try {
      await openPasteFlow(targetProvider);
    } catch (error) {
      toast({
        title: t("aiProviders.signIn.toasts.startFailed", "Could not start sign-in"),
        description: describeError(errorCodeOf(error)),
        variant: "destructive",
      });
    }
  };

  const handlePasteSubmit = async (pasted: string) => {
    if (!pasteModal) return;
    try {
      await finish.mutateAsync({ provider: pasteModal.provider, pasted });
      setPasteModal(null);
      toast({ title: t("aiProviders.signIn.toasts.connected", "Provider connected") });
    } catch (error) {
      const message = describeError(errorCodeOf(error));
      setPasteModal((prev) => (prev ? { ...prev, errorMessage: message } : prev));
      toast({
        title: t("aiProviders.signIn.toasts.finishFailed", "Could not complete sign-in"),
        description: message,
        variant: "destructive",
      });
      throw error;
    }
  };

  const handleTest = async (provider: UserOAuthProviderId) => {
    try {
      const outcome = await test.mutateAsync({ provider });
      if (outcome.ok) {
        toast({
          title: t("aiProviders.signIn.toasts.testOk", "Provider connection verified"),
        });
      } else {
        toast({
          title: t("aiProviders.signIn.toasts.testFailed", "Provider test failed"),
          description: describeError(outcome.error, outcome.error),
          variant: "destructive",
        });
      }
    } catch (error) {
      toast({
        title: t("aiProviders.signIn.toasts.testFailed", "Provider test failed"),
        description: describeError(errorCodeOf(error)),
        variant: "destructive",
      });
    }
  };

  const handleDisconnect = async (provider: UserOAuthProviderId) => {
    try {
      await disconnect.mutateAsync(provider);
      toast({ title: t("aiProviders.signIn.toasts.disconnected", "Provider disconnected") });
    } catch (error) {
      toast({
        title: t("aiProviders.signIn.toasts.disconnectFailed", "Could not disconnect provider"),
        description: describeError(errorCodeOf(error)),
        variant: "destructive",
      });
    }
  };

  return (
    <div className="space-y-3" role="region" aria-label={t("aiProviders.keys.signInRegion", "Sign in with provider")}>
      <Alert role="note">
        <AlertTriangle className="h-4 w-4" aria-hidden="true" />
        <AlertDescription className="text-xs">
          {t(
            "aiProviders.signIn.riskNotice",
            "You are connecting your own AI provider subscription under that provider's terms of service. Provider-side rate limits or account restrictions are your responsibility.",
          )}
        </AlertDescription>
      </Alert>

      {capabilities.isPending ? (
        <Skeleton
          className="h-40"
          aria-label={t("aiProviders.signIn.loading", "Loading provider sign-ins")}
        />
      ) : capabilities.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 p-3 text-sm">
          <span>
            {t("aiProviders.signIn.loadError", "Could not load provider sign-in options.")}
          </span>
          <Button variant="outline" size="sm" onClick={() => void capabilities.refetch()}>
            {t("aiProviders.actions.retry", "Retry")}
          </Button>
        </div>
      ) : (
        <ul className="space-y-2">
          {capabilities.data.providers.map((entry) => {
            const label = USER_OAUTH_PROVIDER_LABELS[entry.oauth_provider];
            const connection = entry.connection;
            const isConnected = connection?.status === "connected";
            const isReauth = connection?.status === "reauth_required";
            const statusText = isConnected
              ? t("aiProviders.signIn.status.connected", "Connected")
              : isReauth
                ? t("aiProviders.signIn.status.reauthRequired", "Needs sign-in again")
                : entry.enabled
                  ? t("aiProviders.signIn.status.notConnected", "Not connected")
                  : t("aiProviders.signIn.status.unavailable", "Unavailable");
            const badgeVariant = isReauth
              ? "destructive"
              : isConnected
                ? "default"
                : "secondary";

            return (
              <li
                key={entry.oauth_provider}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{label}</span>
                    <Badge variant={badgeVariant}>{statusText}</Badge>
                    {!entry.supports_tools && (
                      <Badge variant="outline">
                        {t("aiProviders.signIn.textOnly", "Text only")}
                      </Badge>
                    )}
                  </div>
                  {connection?.account_label && (
                    <p className="text-xs text-muted-foreground">{connection.account_label}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {(!connection || isReauth) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!entry.enabled || busy}
                      onClick={() => void handleConnect(entry)}
                    >
                      {busy && <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                      {isReauth
                        ? t("aiProviders.signIn.actions.reconnect", "Reconnect")
                        : t("aiProviders.signIn.actions.connect", "Connect")}
                    </Button>
                  )}

                  {isConnected && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void handleTest(entry.oauth_provider)}
                    >
                      {t("aiProviders.keys.test", "Test")}
                    </Button>
                  )}

                  {connection && (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button type="button" variant="outline" size="sm" disabled={disconnect.isPending}>
                          {t("aiProviders.signIn.actions.disconnect", "Disconnect")}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>
                            {t("aiProviders.signIn.disconnectTitle", "Disconnect {{provider}}?", {
                              provider: label,
                            })}
                          </AlertDialogTitle>
                          <AlertDialogDescription>
                            {entry.oauth_provider === "zai-coding"
                              ? t(
                                  "aiProviders.signIn.disconnectZaiDesc",
                                  "Stored credentials in Postora will be deleted. The project key minted in your Z.ai account must be removed manually in your Z.ai console.",
                                )
                              : t(
                                  "aiProviders.signIn.disconnectDesc",
                                  "Stored credentials in Postora will be deleted. Requests using this sign-in will stop working unless platform fallback is enabled.",
                                )}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>
                            {t("aiProviders.keys.cancel", "Cancel")}
                          </AlertDialogCancel>
                          <AlertDialogAction
                            disabled={disconnect.isPending}
                            onClick={() => void handleDisconnect(entry.oauth_provider)}
                          >
                            {t("aiProviders.signIn.actions.disconnectConfirm", "Disconnect")}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <DeviceCodeDialog
        open={deviceModal !== null}
        gateway={oauthGateway}
        userId={userId}
        provider={deviceModal?.provider ?? null}
        attempt={deviceModal?.attempt ?? null}
        fallbackFlow={deviceModal?.fallbackFlow ?? null}
        onConnected={() => {
          setDeviceModal(null);
          toast({ title: t("aiProviders.signIn.toasts.connected", "Provider connected") });
        }}
        onCancel={() => setDeviceModal(null)}
        onUsePasteFallback={() => void handleUsePasteFallback()}
      />

      <PkcePasteDialog
        open={pasteModal !== null}
        provider={pasteModal?.provider ?? null}
        authorizeUrl={pasteModal?.authorizeUrl ?? null}
        isPending={finish.isPending}
        errorMessage={pasteModal?.errorMessage ?? null}
        onSubmit={handlePasteSubmit}
        onCancel={() => setPasteModal(null)}
      />
    </div>
  );
}
