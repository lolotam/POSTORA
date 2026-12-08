import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  USER_OAUTH_PROVIDER_LABELS,
  type DeviceAttempt,
  type UserAiOAuthGateway,
  type UserOAuthConnection,
  type UserOAuthProviderId,
} from "../application/ports";
import { useDeviceCodePolling } from "./useUserAiOAuth";
import { useUserOAuthErrorMessage } from "./userOAuthMessages";

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const remainingSec = Math.max(0, Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function DeviceCodeDialog({
  open,
  gateway,
  userId,
  provider,
  attempt,
  fallbackFlow,
  onConnected,
  onCancel,
  onUsePasteFallback,
}: {
  open: boolean;
  gateway: UserAiOAuthGateway;
  userId: string;
  provider: UserOAuthProviderId | null;
  attempt: DeviceAttempt | null;
  fallbackFlow: "pkce_paste" | null;
  onConnected: (connection: UserOAuthConnection) => void;
  onCancel: () => void;
  onUsePasteFallback?: () => void;
}) {
  const { t } = useTranslation("accounts");
  const describeError = useUserOAuthErrorMessage();
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const copiedTimerRef = useRef<number | undefined>(undefined);

  const polling = useDeviceCodePolling({
    gateway,
    userId,
    provider: open ? provider : null,
    attempt: open ? attempt : null,
    onConnected,
  });

  useEffect(() => {
    if (!open || !attempt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, attempt]);

  useEffect(() => {
    window.clearTimeout(copiedTimerRef.current);
    setCopied(false);
  }, [attempt?.attempt]);

  useEffect(() => {
    return () => {
      window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!attempt?.user_code) return;
    try {
      await navigator.clipboard?.writeText(attempt.user_code);
      setCopied(true);
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard write may be blocked by browser permissions.
    }
  };

  const handleCancel = () => {
    void polling.cancel();
    onCancel();
  };

  const providerLabel = provider ? USER_OAUTH_PROVIDER_LABELS[provider] : "";
  const isPolling = polling.status === "polling";
  const hasTerminalProblem =
    polling.status === "expired" || polling.status === "denied" || polling.status === "error";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleCancel();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("aiProviders.signIn.device.title", "Sign in with {{provider}}", {
              provider: providerLabel,
            })}
          </DialogTitle>
          <DialogDescription>
            {attempt?.user_code
              ? t(
                  "aiProviders.signIn.device.descriptionWithCode",
                  "Open the verification page, enter this code, and approve access.",
                )
              : t(
                  "aiProviders.signIn.device.descriptionNoCode",
                  "Open the verification page and approve sign-in in your browser.",
                )}
          </DialogDescription>
        </DialogHeader>

        {attempt && (
          <div className="space-y-4">
            {attempt.user_code && (
              <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/40 p-3">
                <div>
                  <p className="text-xs text-muted-foreground">
                    {t("aiProviders.signIn.device.codeLabel", "Verification code")}
                  </p>
                  <p
                    className="font-mono text-lg font-semibold tracking-wider select-all"
                    data-testid="device-user-code"
                  >
                    {attempt.user_code}
                  </p>
                </div>
                <Button type="button" variant="outline" size="sm" onClick={() => void handleCopy()}>
                  {copied ? <Check className="me-1.5 h-3.5 w-3.5" /> : <Copy className="me-1.5 h-3.5 w-3.5" />}
                  {copied
                    ? t("aiProviders.signIn.device.copied", "Copied")
                    : t("aiProviders.signIn.device.copy", "Copy code")}
                </Button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <Button asChild variant="outline" size="sm">
                <a href={attempt.verification_uri} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="me-1.5 h-3.5 w-3.5" />
                  {t("aiProviders.signIn.device.openVerification", "Open verification page")}
                </a>
              </Button>
              <span className="text-xs text-muted-foreground">
                {t("aiProviders.signIn.device.expiresIn", "Expires in {{time}}", {
                  time: formatCountdown(attempt.expires_at, nowMs),
                })}
              </span>
            </div>

            {isPolling && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>{t("aiProviders.signIn.device.waiting", "Waiting for confirmation…")}</span>
              </div>
            )}

            {hasTerminalProblem && (
              <Alert variant="destructive">
                <AlertDescription>
                  {describeError(polling.errorCode, polling.errorMessage ?? undefined)}
                </AlertDescription>
              </Alert>
            )}

            {fallbackFlow === "pkce_paste" && onUsePasteFallback && (
              <div>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={() => {
                    void polling.cancel();
                    onUsePasteFallback();
                  }}
                >
                  {t("aiProviders.signIn.device.usePasteFallback", "Use a pasted code instead")}
                </Button>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={handleCancel}>
            {t("aiProviders.keys.cancel", "Cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
