import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { ExternalLink, Loader2 } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { USER_OAUTH_PROVIDER_LABELS, type UserOAuthProviderId } from "../application/ports";

export function PkcePasteDialog({
  open,
  provider,
  authorizeUrl,
  isPending,
  errorMessage,
  onSubmit,
  onCancel,
}: {
  open: boolean;
  provider: UserOAuthProviderId | null;
  authorizeUrl: string | null;
  isPending: boolean;
  errorMessage: string | null;
  onSubmit: (pasted: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useTranslation("accounts");
  const [pasted, setPasted] = useState("");
  const inputId = useId();

  useEffect(() => {
    if (!open) {
      setPasted("");
    }
  }, [open, authorizeUrl]);

  const handleClose = () => {
    setPasted("");
    onCancel();
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = pasted.trim();
    if (!trimmed || isPending) return;
    try {
      await onSubmit(trimmed);
      setPasted("");
    } catch {
      // Never embed or log the pasted code; error state is surfaced by caller.
    }
  };

  const providerLabel = provider ? USER_OAUTH_PROVIDER_LABELS[provider] : "";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("aiProviders.signIn.paste.title", "Finish {{provider}} sign-in", {
              provider: providerLabel,
            })}
          </DialogTitle>
          <DialogDescription>
            {provider === "anthropic"
              ? t(
                  "aiProviders.signIn.paste.anthropicDesc",
                  "Open the sign-in page, approve access, then paste the authorization code shown by Anthropic below.",
                )
              : t(
                  "aiProviders.signIn.paste.redirectDesc",
                  "Open the sign-in page, approve access, then copy the full redirect URL (or code) and paste it below.",
                )}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {authorizeUrl && (
            <Button asChild variant="outline" size="sm" className="w-full">
              <a href={authorizeUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="me-1.5 h-3.5 w-3.5" />
                {t("aiProviders.signIn.paste.openSignIn", "Open the sign-in page")}
              </a>
            </Button>
          )}

          <div className="space-y-2">
            <Label htmlFor={inputId}>
              {t("aiProviders.signIn.paste.inputLabel", "Authorization code or redirect URL")}
            </Label>
            <Input
              id={inputId}
              type="password"
              autoComplete="off"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              placeholder={t("aiProviders.signIn.paste.placeholder", "Paste code or full redirect URL")}
              maxLength={4096}
              disabled={isPending}
            />
          </div>

          {errorMessage && (
            <Alert variant="destructive">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={handleClose} disabled={isPending}>
              {t("aiProviders.keys.cancel", "Cancel")}
            </Button>
            <Button type="submit" disabled={!pasted.trim() || isPending}>
              {isPending && <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {t("aiProviders.signIn.paste.finish", "Finish")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
