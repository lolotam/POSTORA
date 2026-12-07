import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { PROVIDERS, type KeyStatus, type ProviderCode } from "../application/ports";
import { useAiProviderKeys } from "./useAiProviderKeys";

export function ProviderRow({ provider, status, keys, draftValue = "", onDraftChange }: {
  provider: ProviderCode;
  status?: KeyStatus;
  keys: ReturnType<typeof useAiProviderKeys>;
  draftValue?: string;
  onDraftChange?: (provider: ProviderCode, value: string) => void;
}) {
  const { t } = useTranslation("accounts");
  const input = useRef<HTMLInputElement>(null);
  const [hasKey, setHasKey] = useState(() => Boolean(draftValue.trim()));
  const busy = keys.isSaving || keys.test.isPending || keys.remove.isPending;
  async function save() {
    const key = input.current?.value.trim();
    if (!key || busy) return;
    try {
      await keys.saveKey(provider, key);
      if (input.current) input.current.value = "";
      onDraftChange?.(provider, "");
      setHasKey(false);
    } catch {
      // The hook reports a sanitized error; preserve the input for correction.
    }
  }
  const statusLabel = !status
    ? t("aiProviders.keys.status.notConnected", "Not connected")
    : status.status === "invalid"
      ? t("aiProviders.keys.status.invalid", "Invalid — reconnect")
      : status.key_hint
        ? t("aiProviders.keys.status.connectedWithHint", "Connected · ends in ••••{{hint}}", { hint: status.key_hint.slice(-4) })
        : t("aiProviders.keys.status.connected", "Connected");

  return <section aria-label={PROVIDERS[provider]} className="space-y-3 rounded-lg border p-4">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="font-medium">{PROVIDERS[provider]}</h3>
      <Badge variant={status?.status === "invalid" ? "destructive" : "secondary"}>
        {statusLabel}
      </Badge>
    </div>
    {status?.last_verified_at && (
      <p className="text-xs text-muted-foreground">
        {t("aiProviders.keys.lastVerified", "Last verified: {{date}}", { date: new Date(status.last_verified_at).toLocaleString() })}
      </p>
    )}
    <div className="flex flex-col gap-2 sm:flex-row">
      <Input
        ref={input}
        type="password"
        defaultValue={draftValue}
        aria-label={t("aiProviders.keys.inputAria", "{{provider}} API key", { provider: PROVIDERS[provider] })}
        autoComplete="new-password"
        placeholder={t("aiProviders.keys.inputPlaceholder", "Enter API key")}
        disabled={busy}
        onChange={event => {
          onDraftChange?.(provider, event.target.value);
          setHasKey(!!event.target.value.trim());
        }}
      />
      <Button type="button" disabled={!hasKey || busy} onClick={() => void save()}>{t("aiProviders.keys.save", "Save")}</Button>
      {status && <>
        <Button type="button" variant="outline" disabled={busy} onClick={() => keys.test.mutate(provider)}>{t("aiProviders.keys.test", "Test")}</Button>
        <AlertDialog>
          <AlertDialogTrigger asChild><Button type="button" variant="outline" disabled={busy}>{t("aiProviders.keys.remove", "Remove")}</Button></AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("aiProviders.keys.removeTitle", "Remove {{provider}} key?", { provider: PROVIDERS[provider] })}</AlertDialogTitle>
              <AlertDialogDescription>{t("aiProviders.keys.removeDesc", "Requests using only this key will stop working. Your routing preferences will stay in place.")}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("aiProviders.keys.cancel", "Cancel")}</AlertDialogCancel>
              <AlertDialogAction disabled={busy} onClick={() => keys.remove.mutate(provider)}>{t("aiProviders.keys.removeConfirm", "Remove key")}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>}
    </div>
  </section>;
}
