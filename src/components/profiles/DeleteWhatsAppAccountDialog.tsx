import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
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
import { AccountSetupSummaryList } from "@/components/messaging/AccountSetupSummaryList";
import { useWhatsAppSetupSummary } from "@/hooks/useWhatsAppSetupSummary";
import {
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
} from "@/lib/whatsappAccountDelete";

// Structural minimum the dialog needs: the WhatsApp setup page and the Profiles
// account rows both satisfy it, so the dialog never depends on the full row type.
export interface DeleteWhatsAppAccountDialogProps {
  account: {
    id: string;
    platform_username: string | null;
    platform_user_id: string | null;
  } | null;
  onCancel: () => void;
  onConfirm: (accountId: string) => Promise<void>;
}

const ACCOUNT_IN_USE = {
  key: "deleteWhatsApp.inUse",
  message: "This account can't be deleted while connectors or partner integrations use it. Remove its connectors first, or disconnect it on the WhatsApp page instead.",
};

// One place decides what a refused delete means: the key is what the dialog translates,
// the message is the English fallback. The codes are the stable values whatsapp-oauth
// answers with (see src/lib/whatsappAccountDelete.ts).
export function deleteAccountError(error: unknown): { key: string; message: string } {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === DELETE_BLOCKED_BY_RECORDS) return ACCOUNT_IN_USE;
  if (code === DELETE_REQUIRES_ADMIN || code === DELETE_REQUIRES_CONNECTOR) {
    return {
      key: "deleteWhatsApp.notAllowed",
      message: "Only the person who connected this account can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.",
    };
  }
  return { key: "deleteWhatsApp.failed", message: "The account could not be deleted. Try again." };
}

export function deleteAccountErrorMessage(error: unknown): string {
  return deleteAccountError(error).message;
}

export function DeleteWhatsAppAccountDialog({
  account,
  onCancel,
  onConfirm,
}: DeleteWhatsAppAccountDialogProps) {
  const { t } = useTranslation("accounts");
  const summary = useWhatsAppSetupSummary(account?.id ?? null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setErrorText(null);
    setDeleting(false);
  }, [account?.id]);

  if (!account) return null;

  const handleConfirm = async () => {
    setErrorText(null);
    // A connector still bound to this account makes the server refuse the delete. Saying so
    // now avoids logging a Direct QR device out for a delete that cannot finish. UX only:
    // the server decides.
    if ((summary.data?.connectors ?? 0) > 0) {
      setErrorText(t(ACCOUNT_IN_USE.key, ACCOUNT_IN_USE.message));
      return;
    }
    setDeleting(true);
    try {
      await onConfirm(account.id);
    } catch (error) {
      const { key, message } = deleteAccountError(error);
      setErrorText(t(key, message));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("deleteWhatsApp.title", 'Delete "{{name}}"?', {
              name: account.platform_username ?? "WhatsApp",
            })}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2 text-sm">
              <p>
                {t("deleteWhatsApp.warning", "This permanently deletes the account and its AI agent setup.")}
              </p>
              <AccountSetupSummaryList summary={summary.data} />
              <p className="text-muted-foreground">
                <Link
                  to="/messaging/whatsapp/setup"
                  className="text-primary underline-offset-4 hover:underline"
                >
                  {t("deleteWhatsApp.useSetupPageInstead", "Disconnect it on the WhatsApp page instead")}
                </Link>
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        {summary.isError && (
          <p className="text-sm text-destructive">
            {t(
              "deleteWhatsApp.summaryFailed",
              "We couldn't load what is attached to this account. Try again later.",
            )}
          </p>
        )}
        {errorText && <p className="text-sm text-destructive">{errorText}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common:cancel", "Cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={deleting || !summary.data}
            onClick={(event) => {
              // Radix closes an AlertDialog on Action unless preventDefault is
              // called; the parent owns closing by clearing the account, and a
              // refused delete must leave the dialog (and its error) on screen.
              event.preventDefault();
              void handleConfirm();
            }}
          >
            {t("deleteWhatsApp.confirm", "Delete account")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
