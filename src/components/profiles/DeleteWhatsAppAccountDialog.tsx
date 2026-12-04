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
  DELETE_ACCOUNT_BUSY,
  DELETE_BLOCKED_BY_RECORDS,
  DELETE_INSTANCE_REMOVAL_FAILED,
  DELETE_REQUIRES_ADMIN,
  DELETE_REQUIRES_CONNECTOR,
  DELETE_REMOTE_LOGOUT_UNCONFIRMED,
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

export function DeleteWhatsAppAccountDialog({
  account,
  onCancel,
  onConfirm,
}: DeleteWhatsAppAccountDialogProps) {
  const { t } = useTranslation("accounts");
  const open = account !== null;
  const accountId = account?.id ?? null;
  // Allocate a fresh query key per dialog opening during render so a reopened account
  // never reads cached counts from an earlier opening or races with an in-flight RPC.
  const [opening, setOpening] = useState<{ accountId: string | null; key: number }>(() => ({
    accountId,
    key: open && accountId ? 1 : 0,
  }));
  const nextOpening =
    opening.accountId !== accountId
      ? { accountId, key: open && accountId ? opening.key + 1 : opening.key }
      : opening;
  if (nextOpening !== opening) {
    setOpening(nextOpening);
  }
  const summary = useWhatsAppSetupSummary(open ? accountId : null, nextOpening.key);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setErrorText(null);
    setDeleting(false);
  }, [account?.id]);

  if (!account) return null;

  // One place decides what a refused delete means: each branch names the key the dialog
  // translates and the English fallback. The codes are the stable values whatsapp-oauth
  // answers with (see src/lib/whatsappAccountDelete.ts). Each key is a literal here on
  // purpose, because the i18n gate only sees a key that is handed straight to t().
  const translateError = (error: unknown): string => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === DELETE_BLOCKED_BY_RECORDS) {
      return t(
        "deleteWhatsApp.inUse",
        "A record Postora has to keep still points at this account. Contact support to remove it.",
      );
    }
    if (code === DELETE_REQUIRES_ADMIN) {
      return t(
        "deleteWhatsApp.notAllowed",
        "Only the person who connected this account can delete it, and they need the admin role in the workspace. Ask the workspace owner to make you an admin.",
      );
    }
    if (code === DELETE_REQUIRES_CONNECTOR) {
      return t(
        "deleteWhatsApp.notConnector",
        "Only the person who connected this account can delete it.",
      );
    }
    if (code === DELETE_REMOTE_LOGOUT_UNCONFIRMED) {
      // The number stays: Postora could not confirm that the phone session is closed,
      // and deleting the row would leave the session live with nothing left to revoke it.
      return t(
        "deleteWhatsApp.remoteLogoutUnconfirmed",
        "This number is still linked on your phone. Remove the linked device in WhatsApp on your phone, then delete the account again.",
      );
    }
    if (code === DELETE_ACCOUNT_BUSY) {
      // Another change to this number is still running. Nothing is wrong with the
      // account, so the dialog stays open and the same delete works a minute later.
      return t(
        "deleteWhatsApp.busy",
        "This number is busy with another action right now. Wait a minute and try again.",
      );
    }
    if (code === DELETE_INSTANCE_REMOVAL_FAILED) {
      // The phone session was closed, but the provider still holds the instance, so the
      // row stays. Removing it is the server's job; the retry is the owner's.
      return t(
        "deleteWhatsApp.instanceRemovalFailed",
        "This WhatsApp number's connection could not be removed. Try again in a minute.",
      );
    }
    return t("deleteWhatsApp.failed", "The account could not be deleted. Try again.");
  };

  const connectorCount = summary.data?.connectors ?? 0;

  const handleConfirm = async () => {
    setErrorText(null);
    setDeleting(true);
    try {
      await onConfirm(account.id);
    } catch (error) {
      setErrorText(translateError(error));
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
              {connectorCount > 0 && (
                <p className="text-muted-foreground">
                  {t(
                    "deleteWhatsApp.connectorsDeleted",
                    "The connectors attached to this account ({{count}}) are deleted with it.",
                    { count: connectorCount },
                  )}
                </p>
              )}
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
          {/* Each opening fetches under its own openingKey, so cached counts from earlier
              openings never pre-populate a new one; Delete stays locked until this
              opening's query has succeeded and is idle (not refetching or paused). */}
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={
              deleting ||
              !summary.isSuccess ||
              summary.data == null ||
              summary.fetchStatus !== "idle"
            }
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
