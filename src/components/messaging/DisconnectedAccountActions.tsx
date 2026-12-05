import { useTranslation } from "react-i18next";
import "@/i18n";
import { Loader2, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";

interface DisconnectedAccountActionsProps {
  /** A reconnect of this row is running. */
  reconnectPending: boolean;
  /** A delete of this row is running. */
  deletePending: boolean;
  /** A delete of ANY row is running, or a QR reconnect / onboarding request is pending:
   *  prevents overlapping delete mutations and keeps a succeeding QR flow from opening the
   *  scanner over a delete confirmation. */
  deleteLocked: boolean;
  /** A reconnect of ANOTHER row is running: one at a time, so its lock is not lost. */
  reconnectLocked?: boolean;
  onReconnect: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onDelete: (event: React.MouseEvent<HTMLButtonElement>) => void;
}

/**
 * The two actions on a "Previously connected" WhatsApp row: a small reconnect icon and a
 * red X that deletes the number for good. They are icons, not labelled buttons, so each
 * carries an accessible name and a tooltip. One component serves the Meta rows and the
 * Direct QR rows so the two lists cannot drift apart.
 *
 * Reconnect and delete on one row exclude each other: a reconnect changes the provider
 * session and then saves the QR on the row, so a delete in between would leave the provider
 * changed and the row gone.
 */
export function DisconnectedAccountActions({
  reconnectPending,
  deletePending,
  deleteLocked,
  reconnectLocked = false,
  onReconnect,
  onDelete,
}: DisconnectedAccountActionsProps) {
  const { t } = useTranslation("whatsapp");
  const reconnectLabel = t("common:reconnect", "Reconnect");
  const deleteLabel = t("setup.deleteForever", "Delete permanently");
  const rowBusy = reconnectPending || deletePending;

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-muted-foreground hover:text-foreground"
        disabled={rowBusy || reconnectLocked}
        onClick={onReconnect}
        aria-label={reconnectLabel}
        title={reconnectLabel}
      >
        {reconnectPending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <RefreshCw className="h-3.5 w-3.5" />
        )}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 text-destructive hover:bg-destructive/10 hover:text-destructive"
        disabled={rowBusy || deleteLocked}
        onClick={onDelete}
        aria-label={deleteLabel}
        title={deleteLabel}
      >
        {deletePending ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <X className="h-4 w-4" />
        )}
      </Button>
    </div>
  );
}
