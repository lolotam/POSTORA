import { type MutableRefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n";
import { ChevronDown, Route } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { PROVIDERS, type AiProvidersGateway, type Capability, type KeyStatus, type ProviderCode, type ProviderModel, type RoutingMode, type RoutingPreference } from "../application/ports";
import { ProviderRow } from "./AiProviderKeysCard";
import { useAiProviderKeys } from "./useAiProviderKeys";
import { useAiProviderModels } from "./useAiProviderModels";
import { useAiRoutingPreferences } from "./useAiRoutingPreferences";

const CAPABILITIES: readonly Capability[] = ["*", "chat", "agent"];
const ROUTING_MODES: readonly RoutingMode[] = ["postora_only", "user_first", "user_only"];
const PROVIDER_CODES = Object.keys(PROVIDERS) as ProviderCode[];
type ConnectionType = "api" | "auth";

function isKeyMode(mode: RoutingMode | "follow"): boolean {
  return mode === "user_first" || mode === "user_only";
}

function ProviderSelect({
  ariaLabel,
  connectionType,
  provider,
  keyList,
  disabled,
  onSelect,
}: {
  ariaLabel: string;
  connectionType: ConnectionType;
  provider: ProviderCode | "";
  keyList: KeyStatus[];
  disabled: boolean;
  onSelect: (code: ProviderCode) => void;
}) {
  const { t, i18n } = useTranslation("accounts");
  const dir = i18n.dir();

  function providerStatusHint(status?: KeyStatus): string {
    if (status?.status === "active") return t("aiProviders.keys.status.connected", "Connected");
    if (status?.status === "invalid") return t("aiProviders.routing.providerStatus.invalid", "Invalid");
    return t("aiProviders.keys.status.notConnected", "Not connected");
  }

  return (
    <Select
      dir={dir}
      value={connectionType === "api" ? provider : ""}
      disabled={disabled}
      onValueChange={value => onSelect(value as ProviderCode)}
    >
      <SelectTrigger aria-label={ariaLabel}>
        <SelectValue placeholder={t("aiProviders.routing.chooseProvider", "Choose provider")} />
      </SelectTrigger>
      <SelectContent>
        {connectionType === "api"
          ? PROVIDER_CODES.map(code => (
              <SelectItem key={code} value={code}>
                <span>{PROVIDERS[code]}</span>{" "}
                <span className="text-xs text-muted-foreground">
                  ({providerStatusHint(keyList.find(key => key.provider_code === code))})
                </span>
              </SelectItem>
            ))
          : PROVIDER_CODES.map(code => (
              <SelectItem key={code} value={code} disabled>
                <span>{PROVIDERS[code]}</span>{" "}
                <span className="text-xs text-muted-foreground">
                  ({t("aiProviders.keys.comingSoon", "Coming soon")})
                </span>
              </SelectItem>
            ))}
      </SelectContent>
    </Select>
  );
}

function ConnectionControls({
  connectionType,
  onConnectionTypeChange,
  provider,
  onProviderChange,
  showProviderSelect,
  keys,
  draftKeysRef,
  busy,
}: {
  connectionType: ConnectionType;
  onConnectionTypeChange: (next: ConnectionType) => void;
  provider: ProviderCode | "";
  onProviderChange: (code: ProviderCode) => void;
  showProviderSelect: boolean;
  keys: ReturnType<typeof useAiProviderKeys>;
  draftKeysRef: MutableRefObject<Partial<Record<ProviderCode, string>>>;
  busy: boolean;
}) {
  const { t, i18n } = useTranslation("accounts");
  const dir = i18n.dir();
  const methodGroupId = useId();
  const apiMethodId = `${methodGroupId}-api`;
  const authMethodId = `${methodGroupId}-auth`;
  const keyList = keys.data ?? [];
  const selectedKeyStatus = provider ? keyList.find(key => key.provider_code === provider) : undefined;

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-sm font-medium">{t("aiProviders.keys.methodLabel", "How would you like to connect?")}</p>
        <RadioGroup
          dir={dir}
          aria-label={t("aiProviders.keys.methodAria", "Connection method")}
          value={connectionType}
          disabled={busy}
          onValueChange={value => onConnectionTypeChange(value as ConnectionType)}
          className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        >
          <div
            className={cn(
              "flex items-center rounded-lg border transition-colors",
              connectionType === "api" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
            )}
          >
            <RadioGroupItem id={apiMethodId} value="api" className="ms-3 shrink-0" />
            <Label htmlFor={apiMethodId} className="flex-1 cursor-pointer p-3 ps-2">
              {t("aiProviders.routing.connectionTypes.api", "API")}
            </Label>
          </div>
          <div
            className={cn(
              "flex items-center rounded-lg border transition-colors",
              connectionType === "auth" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50",
            )}
          >
            <RadioGroupItem id={authMethodId} value="auth" className="ms-3 shrink-0" />
            <Label htmlFor={authMethodId} className="flex-1 cursor-pointer p-3 ps-2">
              {t("aiProviders.routing.connectionTypes.auth", "Auth")}
            </Label>
          </div>
        </RadioGroup>
      </div>

      {showProviderSelect && (
        <ProviderSelect
          ariaLabel={t("aiProviders.routing.keyProviderAria", "Provider")}
          connectionType={connectionType}
          provider={provider}
          keyList={keyList}
          disabled={busy}
          onSelect={onProviderChange}
        />
      )}

      {connectionType === "api" && provider && (
        <ProviderRow
          key={provider}
          provider={provider}
          status={selectedKeyStatus}
          keys={keys}
          draftValue={draftKeysRef.current[provider] ?? ""}
          onDraftChange={(code, value) => {
            draftKeysRef.current[code] = value;
          }}
        />
      )}

      {connectionType === "auth" && (
        <div
          className="space-y-3 rounded-lg border border-dashed p-4"
          role="region"
          aria-label={t("aiProviders.keys.signInRegion", "Sign in with provider")}
        >
          <p className="text-sm text-muted-foreground">
            {t(
              "aiProviders.keys.signInDescription",
              "Signing in with your own provider account or subscription is coming soon. Use an API key to connect right now.",
            )}
          </p>
          <ul className="space-y-2">
            {PROVIDER_CODES.map(code => (
              <li
                key={code}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed p-3 opacity-70"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{PROVIDERS[code]}</span>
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
    </div>
  );
}

function RoutingForm({
  capability,
  preference,
  keys,
  models,
  routing,
  connectionType,
  onModeChange,
  onProviderSelect,
}: {
  capability: Capability;
  preference?: RoutingPreference;
  keys: ReturnType<typeof useAiProviderKeys>;
  models: ProviderModel[];
  routing: ReturnType<typeof useAiRoutingPreferences>;
  connectionType: ConnectionType;
  onModeChange?: (mode: RoutingMode | "follow") => void;
  onProviderSelect?: (provider: ProviderCode) => void;
}) {
  const { t, i18n } = useTranslation("accounts");
  const [mode, setMode] = useState<RoutingMode | "follow">(preference?.mode ?? (capability === "*" ? "postora_only" : "follow"));
  const [provider, setProvider] = useState<ProviderCode | "">(preference?.preferred_provider_code ?? "");
  const [model, setModel] = useState(preference?.preferred_model_id ?? "");
  const [consent, setConsent] = useState(preference?.allow_platform_fallback ?? false);
  const keyList = keys.data ?? [];
  const selectedKeyStatus = provider ? keyList.find(key => key.provider_code === provider) : undefined;
  const selectedProviderConnected = connectionType === "api" && selectedKeyStatus?.status === "active";
  const availableModels = provider ? models.filter(row => row.provider_code === provider) : [];
  const usesKey = isKeyMode(mode);
  const valid = !usesKey || (
    selectedProviderConnected &&
    availableModels.some(row => row.model_id === model) &&
    (mode !== "user_first" || consent)
  );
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
      dir={dir}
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
    {usesKey && (
      <div className="space-y-4">
        <ProviderSelect
          ariaLabel={t("aiProviders.routing.providerAria", "{{capability}} provider", { capability: capabilityName })}
          connectionType={connectionType}
          provider={provider}
          keyList={keyList}
          disabled={busy}
          onSelect={value => {
            setProvider(value);
            setModel("");
            onProviderSelect?.(value);
          }}
        />

        <Select
          dir={dir}
          value={selectedProviderConnected ? model : ""}
          disabled={!selectedProviderConnected || busy}
          onValueChange={setModel}
        >
          <SelectTrigger aria-label={t("aiProviders.routing.modelAria", "{{capability}} model", { capability: capabilityName })}>
            <SelectValue placeholder={t("aiProviders.routing.chooseModel", "Choose model")} />
          </SelectTrigger>
          <SelectContent>
            {availableModels.map(row => (
              <SelectItem key={row.id} value={row.model_id}>{row.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>

        {connectionType === "api" && !provider && (
          <p className="text-sm text-muted-foreground">
            {t("aiProviders.routing.chooseProviderHint", "Choose a provider to connect an API key and select a model.")}
          </p>
        )}
        {connectionType === "api" && provider && !selectedProviderConnected && (
          <p className="text-sm text-muted-foreground">
            {t("aiProviders.routing.saveKeyToSelectModel", "Save an active {{provider}} API key to choose a model.", {
              provider: PROVIDERS[provider],
            })}
          </p>
        )}
        {selectedProviderConnected && !availableModels.length && (
          <p className="text-sm text-muted-foreground">
            {t("aiProviders.routing.noModels", "No active models are available for this provider.")}
          </p>
        )}
      </div>
    )}
    {mode === "user_first" && (
      <label className="flex items-start gap-2 text-sm">
        <Checkbox checked={consent} disabled={busy} onCheckedChange={value => setConsent(value === true)} />
        <span>{t("aiProviders.routing.fallbackConsent", "If my key fails or is invalid, run the request on POSTORA's providers and quota instead.")}</span>
      </label>
    )}
    <Button type="button" onClick={save} disabled={!valid || busy}>{t("aiProviders.routing.save", "Save routing")}</Button>
  </div>;
}

export function AiRoutingCard({
  gateway,
  userId,
}: {
  gateway: AiProvidersGateway;
  userId: string;
}) {
  const { t } = useTranslation("accounts");
  const routing = useAiRoutingPreferences(gateway, userId);
  const keys = useAiProviderKeys(gateway, userId);
  const models = useAiProviderModels(gateway);
  const draftKeysRef = useRef<Partial<Record<ProviderCode, string>>>({});
  const [connectionType, setConnectionType] = useState<ConnectionType>("api");
  const [activeKeyProvider, setActiveKeyProvider] = useState<ProviderCode | "">("");
  const [draftModes, setDraftModes] = useState<Partial<Record<Capability, { prefSignature: string; mode: RoutingMode | "follow" }>>>({});
  const [openOverrides, setOpenOverrides] = useState<Record<"chat" | "agent", boolean>>({ chat: false, agent: false });
  const loading = routing.isPending || keys.isPending || models.isPending;
  const error = routing.isError || keys.isError || models.isError;

  const effectiveModeFor = (capability: Capability): RoutingMode | "follow" => {
    const preference = routing.data?.find(row => row.capability === capability);
    const prefSignature = JSON.stringify(preference ?? null);
    const draft = draftModes[capability];
    return draft && draft.prefSignature === prefSignature
      ? draft.mode
      : (preference?.mode ?? (capability === "*" ? "postora_only" : "follow"));
  };

  const anyKeyMode = !routing.isPending && !routing.isError && CAPABILITIES.some(cap => isKeyMode(effectiveModeFor(cap)));
  const showKeyControls = !loading && (routing.isError || keys.isError || models.isError || anyKeyMode);

  const preferredKeyProvider =
    CAPABILITIES.map(cap => routing.data?.find(row => row.capability === cap))
      .find(pref => pref && isKeyMode(pref.mode) && pref.preferred_provider_code)
      ?.preferred_provider_code ?? "";
  const keyProvider = activeKeyProvider || preferredKeyProvider;

  const hasVisibleFormProviderSelect =
    !error &&
    (isKeyMode(effectiveModeFor("*")) ||
      (openOverrides.chat && isKeyMode(effectiveModeFor("chat"))) ||
      (openOverrides.agent && isKeyMode(effectiveModeFor("agent"))));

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
        keys={keys}
        models={models.data ?? []}
        routing={routing}
        connectionType={connectionType}
        onModeChange={nextMode =>
          setDraftModes(prev => ({
            ...prev,
            [capability]: { prefSignature, mode: nextMode },
          }))
        }
        onProviderSelect={setActiveKeyProvider}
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
      {loading ? <Skeleton className="h-40" aria-label={t("aiProviders.routing.loading", "Loading routing")} /> : <>
        {error ? (
          <div role="alert">
            {t("aiProviders.routing.loadError", "Could not load routing settings.")}{" "}
            <Button type="button" variant="outline" onClick={() => { void routing.refetch(); void keys.refetch(); void models.refetch(); }}>
              {t("aiProviders.actions.retry", "Retry")}
            </Button>
          </div>
        ) : (
          <section aria-label={t("aiProviders.routing.globalLabel", "Global routing")}>{form("*")}</section>
        )}
        {showKeyControls && (
          <ConnectionControls
            connectionType={connectionType}
            onConnectionTypeChange={setConnectionType}
            provider={keyProvider}
            onProviderChange={setActiveKeyProvider}
            showProviderSelect={!hasVisibleFormProviderSelect}
            keys={keys}
            draftKeysRef={draftKeysRef}
            busy={routing.save.isPending || routing.remove.isPending}
          />
        )}
        {!error && overrideCapabilities.map(({ capability, label }) => (
          <Collapsible
            key={capability}
            open={openOverrides[capability]}
            onOpenChange={open => setOpenOverrides(prev => ({ ...prev, [capability]: open }))}
            className="rounded-lg border p-4"
          >
            <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="w-full justify-between text-start">{label}<ChevronDown className="h-4 w-4" aria-hidden="true" /></Button></CollapsibleTrigger>
            <CollapsibleContent className="pt-4"><section aria-label={label}>{form(capability)}</section></CollapsibleContent>
          </Collapsible>
        ))}
      </>}
    </CardContent>
  </Card>;
}
