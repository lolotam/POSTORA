import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { ChevronDown, KeyRound } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { PROVIDERS, type AiProvidersGateway, type KeyStatus, type ProviderCode } from "../application/ports";
import { useAiProviderKeys } from "./useAiProviderKeys";

export type ConnectionMethod = "api_key" | "sign_in";

function ProviderRow({ provider, status, keys }: {
  provider: ProviderCode; status?: KeyStatus; keys: ReturnType<typeof useAiProviderKeys>;
}) {
  const { t } = useTranslation("accounts");
  const input = useRef<HTMLInputElement>(null);
  const [hasKey, setHasKey] = useState(false);
  const busy = keys.isSaving || keys.test.isPending || keys.remove.isPending;
  async function save() {
    const key = input.current?.value.trim();
    if (!key || busy) return;
    try {
      await keys.saveKey(provider, key);
      if (input.current) input.current.value = "";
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
        aria-label={t("aiProviders.keys.inputAria", "{{provider}} API key", { provider: PROVIDERS[provider] })}
        autoComplete="new-password"
        placeholder={t("aiProviders.keys.inputPlaceholder", "Enter API key")}
        disabled={busy}
        onChange={event => setHasKey(!!event.target.value.trim())}
      />
      <Button disabled={!hasKey || busy} onClick={() => void save()}>{t("aiProviders.keys.save", "Save")}</Button>
      {status && <>
        <Button variant="outline" disabled={busy} onClick={() => keys.test.mutate(provider)}>{t("aiProviders.keys.test", "Test")}</Button>
        <AlertDialog>
          <AlertDialogTrigger asChild><Button variant="outline" disabled={busy}>{t("aiProviders.keys.remove", "Remove")}</Button></AlertDialogTrigger>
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

export function AiProviderKeysCard({
  gateway,
  userId,
  connectionMethod: controlledMethod,
  onConnectionMethodChange,
}: {
  gateway: AiProvidersGateway;
  userId: string;
  connectionMethod?: ConnectionMethod;
  onConnectionMethodChange?: (method: ConnectionMethod) => void;
}) {
  const { t } = useTranslation("accounts");
  const keys = useAiProviderKeys(gateway, userId);
  const [localMethod, setLocalMethod] = useState<ConnectionMethod>("api_key");
  const [apiKeysExpanded, setApiKeysExpanded] = useState(false);

  const connectionMethod = controlledMethod ?? localMethod;
  const setConnectionMethod = (next: ConnectionMethod) => {
    if (controlledMethod === undefined) setLocalMethod(next);
    onConnectionMethodChange?.(next);
  };

  const providerCodes = Object.keys(PROVIDERS) as ProviderCode[];
  const connectedCount = providerCodes.filter(provider =>
    keys.data?.some(row => row.provider_code === provider && row.status === "active"),
  ).length;

  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2">
        <KeyRound className="h-5 w-5" aria-hidden="true" />
        {t("aiProviders.keys.title", "Your AI keys")}
      </CardTitle>
    </CardHeader>
    <CardContent className="space-y-4">
      <div className="space-y-2">
        <p className="text-sm font-medium">{t("aiProviders.keys.methodLabel", "How would you like to connect?")}</p>
        <RadioGroup
          aria-label={t("aiProviders.keys.methodAria", "Connection method")}
          value={connectionMethod}
          onValueChange={value => setConnectionMethod(value as ConnectionMethod)}
          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          <label
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm font-medium transition-colors",
              connectionMethod === "api_key" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
            )}
          >
            <RadioGroupItem value="api_key" />
            <span>{t("aiProviders.keys.methods.apiKey", "API key")}</span>
          </label>
          <label
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm font-medium transition-colors",
              connectionMethod === "sign_in" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
            )}
          >
            <RadioGroupItem value="sign_in" />
            <span>{t("aiProviders.keys.methods.signIn", "Sign in (authentication)")}</span>
          </label>
        </RadioGroup>
      </div>

      {connectionMethod === "api_key" ? (
        keys.isPending ? (
          <Skeleton className="h-40" aria-label={t("aiProviders.keys.loading", "Loading AI keys")} />
        ) : keys.isError ? (
          <div role="alert">
            {t("aiProviders.keys.loadError", "Could not load your AI keys.")}{" "}
            <Button variant="outline" onClick={() => void keys.refetch()}>{t("aiProviders.actions.retry", "Retry")}</Button>
          </div>
        ) : (
          <Collapsible open={apiKeysExpanded} onOpenChange={setApiKeysExpanded} className="rounded-lg border">
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                className="flex h-auto w-full items-center justify-between gap-2 p-4 text-start font-medium hover:bg-muted/40"
              >
                <span className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t("aiProviders.keys.accordionTitle", "API keys")}</span>
                </span>
                <span className="flex items-center gap-2">
                  <Badge variant="secondary">
                    {t("aiProviders.keys.connectedCount", "{{connected}} of {{total}} connected", {
                      connected: connectedCount,
                      total: providerCodes.length,
                    })}
                  </Badge>
                  <ChevronDown
                    className={cn("h-4 w-4 shrink-0 transition-transform duration-200", apiKeysExpanded && "rotate-180")}
                    aria-hidden="true"
                  />
                </span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-4 border-t p-4">
              {providerCodes.map(provider => (
                <ProviderRow
                  key={provider}
                  provider={provider}
                  status={keys.data?.find(row => row.provider_code === provider)}
                  keys={keys}
                />
              ))}
            </CollapsibleContent>
          </Collapsible>
        )
      ) : (
        <div className="space-y-3" role="region" aria-label={t("aiProviders.keys.signInRegion", "Sign in with provider")}>
          <p className="text-sm text-muted-foreground">
            {t("aiProviders.keys.signInDescription", "Sign in with your own provider account or subscription is coming soon. Use an API key to connect right now.")}
          </p>
          <ul className="space-y-2">
            {providerCodes.map(provider => (
              <li
                key={provider}
                aria-disabled="true"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed p-3 opacity-70"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{PROVIDERS[provider]}</span>
                  <Badge variant="secondary">{t("aiProviders.keys.comingSoon", "Coming soon")}</Badge>
                </div>
                <Button type="button" variant="outline" size="sm" disabled>
                  {t("aiProviders.keys.signInButton", "Sign in")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </CardContent>
  </Card>;
}
