import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";
import type { usePostDelete } from "@/hooks/history/usePostDelete";

type Props = NonNullable<ReturnType<typeof usePostDelete>["deletion"]>;

export function DeletePostDialog({ remote, records, targets, busy, progress, onClose, onThreads, onConfirm }: Props) {
  const { t } = useTranslation("history");
  const threads = t("details.deleteFromThreads", "Delete from Threads");
  return (
    <AlertDialog open onOpenChange={open => { if (!open) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {remote ? t("deletion.liveTitle", "Delete from Threads? Live posts: {{total}}.", { total: targets.length })
              : t("deletion.title", "Remove from History? Selected records: {{total}}", { total: records.length })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {remote ? t("deletion.live", "This permanently deletes the listed posts on Threads only. History and library files stay intact.")
              : t("deletion.local", "Permanently remove History records only. Published posts and library files stay intact. Removing a scheduled post prevents future dispatch, but cannot stop publishing already underway.")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {!remote && <ul className="max-h-44 space-y-2 overflow-auto text-sm">
          {records.map(record => (
            <li key={record.id} className="break-words">
              {record.caption && <bdi>{record.caption}</bdi>}
              <code dir="ltr" className="block break-all text-xs text-muted-foreground">{record.id}</code>
            </li>
          ))}
        </ul>}
        {remote && <ul className="max-h-36 overflow-auto text-sm text-muted-foreground">
          {targets.map(target => <li key={target.thread_id}>Threads · <bdi>{target.thread_id}</bdi></li>)}
        </ul>}
        {busy && <div role="status" className="text-sm">
          {progress ? t("deletion.progress", "Deleted: {{deleted}} · Failed: {{failed}} · Unconfirmed: {{unconfirmed}}", { ...progress })
            : t("deletion.busy", "Deleting…")}
          {!!progress?.waiting && <p>{t("deletion.wait", "Threads rate limit. Retrying in {{seconds}} seconds…", { seconds: progress.waiting })}</p>}
        </div>}
        {!remote && targets.length > 0 && <Button variant="outline" disabled={busy} onClick={onThreads}>{threads}</Button>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("common:cancel", "Cancel")}</AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={onConfirm}>
            {remote ? threads : t("deletion.localButton", "Delete from History only")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
