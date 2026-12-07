import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { ChevronDown, Route } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectGroup, SelectLabel, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { PROVIDERS, type AiProvidersGateway, type Capability, type KeyStatus, type ProviderCode, type ProviderModel, type RoutingMode, type RoutingPreference } from "../application/ports";
import { useAiProviderKeys } from "./useAiProviderKeys";
import { useAiProviderModels } from "./useAiProviderModels";
import { useAiRoutingPreferences } from "./useAiRoutingPreferences";

const CAPABILITIES: readonly Capability[] = ["*", "chat", "agent"];
const ROUTING_MODES: readonly RoutingMode[] = ["postora_only", "user_first", "user_only"];

function isKeyMode(mode: RoutingMode | "follow"): boolean {
  return mode === "user_first" || mode === "user_only";
}

function RoutingForm({ capability, preference, keys, models, routing, grouped, onModeChange }: {
  capability: Capability; preference?: RoutingPreference; keys: KeyStatus[]; models: ProviderModel[];
  routing: ReturnType<typeof useAiRoutingPreferences>;
  grouped: boolean;
  onModeChange?: (mode: RoutingMode | "follow") => void;
}) {
  const { t, i18n } = useTranslation("accounts");
  const [mode, setMode] = useState<RoutingMode | "follow">(preference?.mode ?? (capability === "*" ? "postora_only" : "follow"));
  const [provider, setProvider] = useState<ProviderCode | "">(preference?.preferred_provider_code ?? "");
  const [model, setModel] = useState(preference?.preferred_model_id ?? "");
  const [consent, setConsent] = useState(preference?.allow_platform_fallback ?? false);
  const connected = keys.filter(key => key.status === "active");
  const availableModels = models.filter(row => row.provider_code === provider);
  const usesKey = isKeyMode(mode);
  const valid = !usesKey || (connected.some(key => key.provider_code === provider) && availableModels.some(row => row.model_id === model) && (mode !== "user_first" || consent));
  const busy = routing.save.isPending || routing.remove.isPending;
  const dir = i18n.dir();
  const radioGroupId = useId();
  const capabilityName = (() => {
    switch (capability) {
      case "*":
        return t("aiProviders.routing.capabilityLabels.all", "All");
      case "chat":
        return t("aiProviders.routing.capabilityLabels.chat", "Chat");
      case "agent":
        return t("aiProviders.routing.capabilityLabels.agent", "Agent");
    }
  })();

  function modeLabel(value: RoutingMode): string {
    switch (value) {
      case "postora_only":
        return t("aiProviders.routing.modes.postoraOnly", "Use POSTORA providers");
      case "user_first":
        return t("aiProviders.routing.modes.userFirst", "Use my keys first, then POSTORA");
      case "user_only":
        return t("aiProviders.routing.modes.userOnly", "Use only my keys");
    }
  }

  function save() {
    if (!valid || busy) return;
    if (mode === "follow") {
      routing.remove.mutate(capability);
      return;
    }
    routing.save.mutate({
      capability, mode,
      preferred_provider_code: usesKey ? provider as ProviderCode : null,
      preferred_model_id: usesKey ? model : null,
      allow_platform_fallback: mode === "user_first",
    });
  }

  return <div className="space-y-4">
    <RadioGroup
      aria-label={t("aiProviders.routing.modeAria", "{{capability}} routing mode", { capability: capabilityName })}
      value={mode}
      disabled={busy}
      onValueChange={value => {
        const next = value as typeof mode;
        setMode(next);
        setConsent(false);
        onModeChange?.(next);
      }}
    >
      {capability !== "*" && (() => {
        const itemId = `${radioGroupId}-follow`;
        return (
          <div className="flex items-center gap-2">
            <RadioGroupItem id={itemId} value="follow" />
            <Label htmlFor={itemId} className="cursor-pointer font-normal">
              {t("aiProviders.routing.modes.followGlobal", "Follow global")}
            </Label>
          </div>
        );
      })()}
      {ROUTING_MODES.map(value => {
        const itemId = `${radioGroupId}-${value}`;
        return (
          <div key={value} className="flex items-center gap-2">
            <RadioGroupItem id={itemId} value={value} />
            <Label htmlFor={itemId} className="cursor-pointer font-normal">
              {modeLabel(value)}
            </Label>
          </div>
        );
      })}
    </RadioGroup>
    {usesKey && <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Select dir={dir} value={provider} disabled={busy} onValueChange={value => { setProvider(value as ProviderCode); setModel(""); }}>
          <SelectTrigger aria-label={t("aiProviders.routing.providerAria", "{{capability}} provider", { capability: capabilityName })}>
            <SelectValue placeholder={t("aiProviders.routing.chooseProvider", "Choose connected provider")} />
          </SelectTrigger>
          <SelectContent>{grouped ? <>
            <SelectGroup>
              <SelectLabel>{t("aiProviders.routing.groups.api", "API")}</SelectLabel>
              {connected.map(key => <SelectItem key={key.provider_code} value={key.provider_code}>{PROVIDERS[key.provider_code]}</SelectItem>)}
            </SelectGroup>
            <SelectGroup>
              <SelectLabel>{t("aiProviders.routing.groups.auth", "Auth")}</SelectLabel>
              <SelectItem value="disabled:Claude subscription" disabled>
                {t("aiProviders.routing.authClaudeDisabled", "Claude subscription — Managed by POSTORA administrator; use POSTORA providers")}
              </SelectItem>
              <SelectItem value="disabled:OpenAI Codex subscription" disabled>
                {t("aiProviders.routing.authCodexDisabled", "OpenAI Codex subscription — Managed by POSTORA administrator; use POSTORA providers")}
              </SelectItem>
            </SelectGroup>
          </> : connected.map(key => <SelectItem key={key.provider_code} value={key.provider_code}>{PROVIDERS[key.provider_code]}</SelectItem>)}</SelectContent>
        </Select>
        <Select dir={dir} value={model} disabled={!provider || busy} onValueChange={setModel}>
          <SelectTrigger aria-label={t("aiProviders.routing.modelAria", "{{capability}} model", { capability: capabilityName })}>
            <SelectValue placeholder={t("aiProviders.routing.chooseModel", "Choose model")} />
          </SelectTrigger>
          <SelectContent>{grouped ? <>
            <SelectGroup>
              <SelectLabel>{t("aiProviders.routing.groups.api", "API")}</SelectLabel>
              {availableModels.map(row => <SelectItem key={row.id} value={row.model_id}>{row.name}</SelectItem>)}
            </SelectGroup>
            <SelectGroup>
              <SelectLabel>{t("aiProviders.routing.groups.auth", "Auth")}</SelectLabel>
              <SelectItem value="disabled:auth" disabled>
                {t("aiProviders.routing.authModelDisabled", "Managed by POSTORA administrator; use POSTORA providers")}
              </SelectItem>
            </SelectGroup>
          </> : availableModels.map(row => <SelectItem key={row.id} value={row.model_id}>{row.name}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {!connected.length && <p className="text-sm text-muted-foreground">{t("aiProviders.routing.connectKeyHint", "Connect an AI key below to choose a provider.")}</p>}
      {provider && !availableModels.length && <p className="text-sm text-muted-foreground">{t("aiProviders.routing.noModels", "No active models are available for this provider.")}</p>}
    </>}
    {mode === "user_first" && (
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={consent} disabled={busy} onCheckedChange={value => setConsent(value === true)} />
        <span>{t("aiProviders.routing.fallbackConsent", "If my key fails or is invalid, run the request on POSTORA's providers and quota instead.")}</span>
      </label>
    )}
    <Button onClick={save} disabled={!valid || busy}>{t("aiProviders.routing.save", "Save routing")}</Button>
  </div>;
}

export function AiRoutingCard({
  gateway,
  userId,
  onUsesKeysChange,
}: {
  gateway: AiProvidersGateway;
  userId: string;
  onUsesKeysChange?: (usesKeys: boolean) => void;
}) {
  const { t } = useTranslation("accounts");
  const routing = useAiRoutingPreferences(gateway, userId);
  const keys = useAiProviderKeys(gateway, userId);
  const models = useAiProviderModels(gateway);
  const policy = useQuery({ queryKey: ["ai-routing-list-policy"], queryFn: () => gateway.routingListPolicy?.() ?? Promise.resolve({ enabled: false }), retry: false });
  const [draftModes, setDraftModes] = useState<Partial<Record<Capability, { prefSignature: string; mode: RoutingMode | "follow" }>>>({});
  const loading = routing.isPending || keys.isPending || models.isPending || policy.isPending;
  const error = routing.isError || keys.isError || models.isError || policy.isError;

  const usesKeys = routing.isPending
    ? false
    : routing.isError || CAPABILITIES.some(capability => {
        const preference = routing.data?.find(row => row.capability === capability);
        const prefSignature = JSON.stringify(preference ?? null);
        const draft = draftModes[capability];
        const effectiveMode = draft && draft.prefSignature === prefSignature
          ? draft.mode
          : (preference?.mode ?? (capability === "*" ? "postora_only" : "follow"));
        return isKeyMode(effectiveMode);
      });

  useEffect(() => {
    onUsesKeysChange?.(usesKeys);
  }, [usesKeys, onUsesKeysChange]);

  const form = (capability: Capability) => {
    const preference = routing.data?.find(row => row.capability === capability);
    const prefSignature = JSON.stringify(preference ?? null);
    // Remount only this capability after its persisted value changes. Background
    // refetches with identical data must not erase unsaved edits in another form.
    return (
      <RoutingForm
        key={`${capability}:${JSON.stringify(preference)}`}
        capability={capability}
        preference={preference}
        keys={keys.data ?? []}
        models={models.data ?? []}
        routing={routing}
        grouped={policy.data?.enabled === true}
        onModeChange={nextMode =>
          setDraftModes(prev => ({
            ...prev,
            [capability]: { prefSignature, mode: nextMode },
          }))
        }
      />
    );
  };

  const overrideCapabilities: readonly { capability: "chat" | "agent"; label: string }[] = [
    { capability: "chat", label: t("aiProviders.routing.capabilities.chat", "Chat (captions & hashtags)") },
    { capability: "agent", label: t("aiProviders.routing.capabilities.agent", "Agent replies") },
  ];

  return <Card>
    <CardHeader><CardTitle className="flex items-center gap-2"><Route className="h-5 w-5" aria-hidden="true" />{t("aiProviders.routing.title", "Routing")}</CardTitle></CardHeader>
    <CardContent className="space-y-6">
      {loading ? <Skeleton className="h-40" aria-label={t("aiProviders.routing.loading", "Loading routing")} /> : error ? (
        <div role="alert">
          {t("aiProviders.routing.loadError", "Could not load routing settings.")}{" "}
          <Button variant="outline" onClick={() => { void routing.refetch(); void keys.refetch(); void models.refetch(); void policy.refetch(); }}>
            {t("aiProviders.actions.retry", "Retry")}
          </Button>
        </div>
      ) : <>
        {policy.data?.enabled && <p className="text-sm text-muted-foreground">{t("aiProviders.routing.policyHint", "API uses your own keys. Auth: Managed by POSTORA administrator; use POSTORA providers.")}</p>}
        <section aria-label={t("aiProviders.routing.globalLabel", "Global routing")}>{form("*")}</section>
        {overrideCapabilities.map(({ capability, label }) => <Collapsible key={capability} className="rounded-lg border p-4">
          <CollapsibleTrigger asChild><Button variant="ghost" className="w-full justify-between">{label}<ChevronDown className="h-4 w-4" aria-hidden="true" /></Button></CollapsibleTrigger>
          <CollapsibleContent className="pt-4"><section aria-label={label}>{form(capability)}</section></CollapsibleContent>
        </Collapsible>)}
      </>}
    </CardContent>
  </Card>;
}
