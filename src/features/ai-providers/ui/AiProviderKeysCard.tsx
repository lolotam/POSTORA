import { type MutableRefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "@/i18n";
import { ChevronDown, KeyRound } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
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
import { cn } from "@/lib/utils";
import {
  PROVIDERS,
  type AiProvidersGateway,
  type KeyStatus,
  type ProviderCode,
  type UserAiOAuthGateway,
} from "../application/ports";
import { AiProviderSignInList } from "./AiProviderSignInList";
import { useAiProviderKeys } from "./useAiProviderKeys";

export type ConnectionMethod = "api_key" | "sign_in";

function placeholderForProvider(provider: ProviderCode, t: TFunction): string {
  switch (provider) {
    case "moonshot":
      return t("aiProviders.keys.placeholders.moonshot", "Enter Kimi Code API key");
    case "zai":
      return t("aiProviders.keys.placeholders.zai", "Enter GLM Coding Plan key");
    case "minimax":
      return t("aiProviders.keys.placeholders.minimax", "Enter MiniMax Coding Plan key");
    default:
      return t("aiProviders.keys.inputPlaceholder", "Enter API key");
  }
}

function ProviderRow({ provider, status, keys, draftValue = "", onDraftChange }: {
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

  return (
    <section aria-label={PROVIDERS[provider]} className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{PROVIDERS[provider]}</h3>
        <Badge variant={status?.status === "invalid" ? "destructive" : "secondary"}>
          {statusLabel}
        </Badge>
      </div>
      {status?.last_verified_at && (
        <p className="text-xs text-muted-foreground">
          {t("aiProviders.keys.lastVerified", "Last verified: {{date}}", {
            date: new Date(status.last_verified_at).toLocaleString(),
          })}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          ref={input}
          type="password"
          defaultValue={draftValue}
          aria-label={t("aiProviders.keys.inputAria", "{{provider}} API key", { provider: PROVIDERS[provider] })}
          autoComplete="new-password"
          placeholder={placeholderForProvider(provider, t)}
          disabled={busy}
          onChange={event => {
            onDraftChange?.(provider, event.target.value);
            setHasKey(!!event.target.value.trim());
          }}
        />
        <Button disabled={!hasKey || busy} onClick={() => void save()}>
          {t("aiProviders.keys.save", "Save")}
        </Button>
        {status && (
          <>
            <Button variant="outline" disabled={busy} onClick={() => keys.test.mutate(provider)}>
              {t("aiProviders.keys.test", "Test")}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="outline" disabled={busy}>
                  {t("aiProviders.keys.remove", "Remove")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {t("aiProviders.keys.removeTitle", "Remove {{provider}} key?", { provider: PROVIDERS[provider] })}
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {t("aiProviders.keys.removeDesc", "Requests using only this key will stop working. Your routing preferences will stay in place.")}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("aiProviders.keys.cancel", "Cancel")}</AlertDialogCancel>
                  <AlertDialogAction disabled={busy} onClick={() => keys.remove.mutate(provider)}>
                    {t("aiProviders.keys.removeConfirm", "Remove key")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        )}
      </div>
    </section>
  );
}

export function AiProviderKeysCard({
  gateway,
  oauthGateway,
  userId,
  connectionMethod: controlledMethod,
  onConnectionMethodChange,
  apiKeysExpanded: controlledExpanded,
  onApiKeysExpandedChange,
  draftKeysRef: externalDraftsRef,
}: {
  gateway: AiProvidersGateway;
  oauthGateway?: UserAiOAuthGateway;
  userId: string;
  connectionMethod?: ConnectionMethod;
  onConnectionMethodChange?: (method: ConnectionMethod) => void;
  apiKeysExpanded?: boolean;
  onApiKeysExpandedChange?: (expanded: boolean) => void;
  draftKeysRef?: MutableRefObject<Partial<Record<ProviderCode, string>>>;
}) {
  const { t } = useTranslation("accounts");
  const keys = useAiProviderKeys(gateway, userId);
  const methodGroupId = useId();
  const apiKeyMethodId = `${methodGroupId}-api-key`;
  const signInMethodId = `${methodGroupId}-sign-in`;

  const isMethodControlled = controlledMethod !== undefined && onConnectionMethodChange !== undefined;
  const [localMethod, setLocalMethod] = useState<ConnectionMethod>(controlledMethod ?? "api_key");
  const connectionMethod = isMethodControlled ? controlledMethod : localMethod;
  const setConnectionMethod = (next: ConnectionMethod) => {
    if (!isMethodControlled) setLocalMethod(next);
    onConnectionMethodChange?.(next);
  };

  const isExpandedControlled = controlledExpanded !== undefined && onApiKeysExpandedChange !== undefined;
  const [localExpanded, setLocalExpanded] = useState(controlledExpanded ?? false);
  const apiKeysExpanded = isExpandedControlled ? controlledExpanded : localExpanded;
  const setApiKeysExpanded = (next: boolean) => {
    if (!isExpandedControlled) setLocalExpanded(next);
    onApiKeysExpandedChange?.(next);
  };

  const fallbackDraftsRef = useRef<Partial<Record<ProviderCode, string>>>({});
  const draftsRef = externalDraftsRef ?? fallbackDraftsRef;

  const providerCodes = Object.keys(PROVIDERS) as ProviderCode[];
  const connectedCount = providerCodes.filter(provider =>
    keys.data?.some(row => row.provider_code === provider && row.status === "active"),
  ).length;
  const invalidCount = providerCodes.filter(provider =>
    keys.data?.some(row => row.provider_code === provider && row.status === "invalid"),
  ).length;

  return (
    <Card>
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
            <div
              className={cn(
                "flex items-center rounded-lg border transition-colors",
                connectionMethod === "api_key" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
              )}
            >
              <RadioGroupItem id={apiKeyMethodId} value="api_key" className="ms-3 shrink-0" />
              <Label htmlFor={apiKeyMethodId} className="flex-1 cursor-pointer p-3 ps-2">
                {t("aiProviders.keys.methods.apiKey", "API key")}
              </Label>
            </div>
            <div
              className={cn(
                "flex items-center rounded-lg border transition-colors",
                connectionMethod === "sign_in" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
              )}
            >
              <RadioGroupItem id={signInMethodId} value="sign_in" className="ms-3 shrink-0" />
              <Label htmlFor={signInMethodId} className="flex-1 cursor-pointer p-3 ps-2">
                {t("aiProviders.keys.methods.signIn", "Sign in (authentication)")}
              </Label>
            </div>
          </RadioGroup>
        </div>

        <div
          hidden={connectionMethod !== "api_key"}
          className={cn(connectionMethod !== "api_key" && "hidden")}
        >
          {keys.isPending ? (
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
                    {invalidCount > 0 && (
                      <Badge variant="destructive">
                        {t("aiProviders.keys.invalidCount", "{{count}} invalid", { count: invalidCount })}
                      </Badge>
                    )}
                    <ChevronDown
                      className={cn("h-4 w-4 shrink-0 transition-transform duration-200", apiKeysExpanded && "rotate-180")}
                      aria-hidden="true"
                    />
                  </span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent
                forceMount
                hidden={!apiKeysExpanded}
                className={cn("space-y-4 border-t p-4", !apiKeysExpanded && "hidden")}
              >
                {providerCodes.map(provider => (
                  <ProviderRow
                    key={provider}
                    provider={provider}
                    status={keys.data?.find(row => row.provider_code === provider)}
                    keys={keys}
                    draftValue={draftsRef.current[provider] ?? ""}
                    onDraftChange={(code, value) => {
                      draftsRef.current[code] = value;
                    }}
                  />
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
        {connectionMethod === "sign_in" && oauthGateway && (
          <AiProviderSignInList oauthGateway={oauthGateway} userId={userId} />
        )}
      </CardContent>
    </Card>
  );
}
