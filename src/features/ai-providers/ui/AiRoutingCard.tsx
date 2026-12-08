import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "@/i18n";
import { ChevronDown, Route } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DEFAULT_TOOL_SUPPORT,
  PROVIDERS,
  type AiProvidersGateway,
  type AuthMethod,
  type Capability,
  type KeyStatus,
  type ProviderCode,
  type ProviderModel,
  type RoutingMode,
  type RoutingPreference,
  type UserAiOAuthGateway,
  type UserOAuthCapabilities,
  type UserOAuthProviderId,
} from "../application/ports";
import { useAiProviderKeys } from "./useAiProviderKeys";
import { useAiCredentialPairModels, useAiProviderModels } from "./useAiProviderModels";
import { useAiRoutingPreferences } from "./useAiRoutingPreferences";
import { useUserAiOAuthCapabilities } from "./useUserAiOAuth";

const CAPABILITIES: readonly Capability[] = ["*", "chat", "agent"];
const ROUTING_MODES: readonly RoutingMode[] = ["postora_only", "user_first", "user_only"];

function isKeyMode(mode: RoutingMode | "follow"): boolean {
  return mode === "user_first" || mode === "user_only";
}

function encodeCredentialPair(provider: ProviderCode, authMethod: AuthMethod): string {
  return `${provider}:${authMethod}`;
}

function decodeCredentialPair(value: string): { provider: ProviderCode; authMethod: AuthMethod } | null {
  const idx = value.lastIndexOf(":");
  if (idx <= 0) return null;
  const provider = value.slice(0, idx);
  const authMethod = value.slice(idx + 1);
  if (!(provider in PROVIDERS)) return null;
  if (authMethod !== "api_key" && authMethod !== "oauth") return null;
  return { provider: provider as ProviderCode, authMethod };
}

function oauthLabelForProvider(oauthProvider: UserOAuthProviderId, t: TFunction): string {
  switch (oauthProvider) {
    case "openai-codex":
      return t("aiProviders.routing.authLabels.chatgptSubscription", "OpenAI — ChatGPT subscription");
    case "anthropic":
      return t("aiProviders.routing.authLabels.claudeSubscription", "Anthropic — Claude subscription");
    case "openrouter":
      return t("aiProviders.routing.authLabels.openrouterSignIn", "OpenRouter — Sign in");
    case "kimi-coding":
      return t("aiProviders.routing.authLabels.kimiSubscription", "Kimi Code (kimi.ai) — Subscription");
    case "zai-coding":
      return t("aiProviders.routing.authLabels.zaiSubscription", "GLM Coding Plan (Z.ai) — Sign in");
    case "minimax-code":
      return t("aiProviders.routing.authLabels.minimaxSubscription", "MiniMax Coding Plan — Sign in");
  }
}

interface CredentialPairOption {
  value: string;
  provider: ProviderCode;
  authMethod: AuthMethod;
  oauthProvider: UserOAuthProviderId | null;
  label: string;
  supportsTools: boolean;
  disabled: boolean;
  isConnected: boolean;
}

function buildCredentialOptions({
  capability,
  keys,
  oauthCapabilities,
  t,
}: {
  capability: Capability;
  keys: KeyStatus[];
  oauthCapabilities?: UserOAuthCapabilities;
  t: TFunction;
}): CredentialPairOption[] {
  const options: CredentialPairOption[] = [];
  const textOnlySuffix = t("aiProviders.signIn.textOnly", "Text only");

  for (const key of keys) {
    if (key.status !== "active") continue;
    const supportsTools = DEFAULT_TOOL_SUPPORT[key.provider_code].api_key;
    const baseLabel = `${PROVIDERS[key.provider_code]} — ${t("aiProviders.routing.authLabels.apiKey", "API key")}`;
    const showTextOnly = !supportsTools && (capability === "*" || capability === "agent");
    options.push({
      value: encodeCredentialPair(key.provider_code, "api_key"),
      provider: key.provider_code,
      authMethod: "api_key",
      oauthProvider: null,
      label: showTextOnly ? `${baseLabel} (${textOnlySuffix})` : baseLabel,
      supportsTools,
      disabled: capability === "agent" && !supportsTools,
      isConnected: true,
    });
  }

  for (const entry of oauthCapabilities?.providers ?? []) {
    if (!entry.connection) continue;
    const baseLabel = oauthLabelForProvider(entry.oauth_provider, t);
    const isReauth = entry.connection.status === "reauth_required";
    const isUnavailable = !isReauth && (!oauthCapabilities?.enabled || !entry.enabled);
    const showTextOnly = !entry.supports_tools && (capability === "*" || capability === "agent");
    let label = baseLabel;
    if (isReauth) {
      label = `${baseLabel} (${t("aiProviders.signIn.status.reauthRequired", "Needs sign-in again")})`;
    } else if (isUnavailable) {
      label = `${baseLabel} (${t("aiProviders.signIn.status.unavailable", "Unavailable")})`;
    } else if (showTextOnly) {
      label = `${baseLabel} (${textOnlySuffix})`;
    }

    options.push({
      value: encodeCredentialPair(entry.provider_code, "oauth"),
      provider: entry.provider_code,
      authMethod: "oauth",
      oauthProvider: entry.oauth_provider,
      label,
      supportsTools: entry.supports_tools,
      disabled: isReauth || isUnavailable || (capability === "agent" && !entry.supports_tools),
      isConnected: entry.connection.status === "connected" && !isUnavailable,
    });
  }

  return options;
}

function RoutingForm({
  capability,
  preference,
  keys,
  catalogModels,
  oauthCapabilities,
  gateway,
  oauthGateway,
  userId,
  routing,
  keysSlot,
  onModeChange,
}: {
  capability: Capability;
  preference?: RoutingPreference;
  keys: KeyStatus[];
  catalogModels: ProviderModel[];
  oauthCapabilities?: UserOAuthCapabilities;
  gateway: AiProvidersGateway;
  oauthGateway?: UserAiOAuthGateway;
  userId: string;
  routing: ReturnType<typeof useAiRoutingPreferences>;
  keysSlot?: ReactNode;
  onModeChange?: (mode: RoutingMode | "follow") => void;
}) {
  const { t, i18n } = useTranslation("accounts");
  const [mode, setMode] = useState<RoutingMode | "follow">(
    preference?.mode ?? (capability === "*" ? "postora_only" : "follow"),
  );
  const initialPair = preference?.preferred_provider_code
    ? encodeCredentialPair(
        preference.preferred_provider_code,
        preference.preferred_auth_method === "oauth" ? "oauth" : "api_key",
      )
    : "";
  const [selectedPairValue, setSelectedPairValue] = useState(initialPair);
  const [model, setModel] = useState(preference?.preferred_model_id ?? "");
  const [consent, setConsent] = useState(preference?.allow_platform_fallback ?? false);

  const options = useMemo(
    () => buildCredentialOptions({ capability, keys, oauthCapabilities, t }),
    [capability, keys, oauthCapabilities, t],
  );

  const selectedOption = options.find((opt) => opt.value === selectedPairValue);
  const decoded = decodeCredentialPair(selectedPairValue);
  const usesKey = isKeyMode(mode);

  const dynamicModels = useAiCredentialPairModels({
    gateway,
    oauthGateway,
    userId,
    provider: decoded?.provider ?? null,
    authMethod: decoded?.authMethod ?? "api_key",
    oauthProvider: selectedOption?.oauthProvider ?? null,
    enabled: Boolean(usesKey && selectedOption?.isConnected),
  });

  const availableModels = useMemo(() => {
    if (!decoded) return [];
    if (dynamicModels.requiresDynamicFetch) return dynamicModels.data;
    return catalogModels.filter((row) => row.provider_code === decoded.provider);
  }, [catalogModels, decoded, dynamicModels.data, dynamicModels.requiresDynamicFetch]);

  const modelsPending = usesKey && dynamicModels.requiresDynamicFetch && dynamicModels.isPending;
  const modelsError = usesKey && dynamicModels.requiresDynamicFetch && dynamicModels.isError;

  const valid =
    !usesKey ||
    (Boolean(selectedOption && !selectedOption.disabled && selectedOption.isConnected) &&
      availableModels.some((row) => row.model_id === model) &&
      (mode !== "user_first" || consent));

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
      capability,
      mode,
      preferred_provider_code: usesKey && decoded ? decoded.provider : null,
      preferred_model_id: usesKey ? model : null,
      preferred_auth_method: usesKey && decoded ? decoded.authMethod : "api_key",
      allow_platform_fallback: mode === "user_first",
    });
  }

  return (
    <div className="space-y-4">
      <RadioGroup
        aria-label={t("aiProviders.routing.modeAria", "{{capability}} routing mode", { capability: capabilityName })}
        value={mode}
        disabled={busy}
        onValueChange={(value) => {
          const next = value as typeof mode;
          setMode(next);
          setConsent(false);
          onModeChange?.(next);
        }}
      >
        {capability !== "*" &&
          (() => {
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
        {ROUTING_MODES.map((value) => {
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
      {usesKey && keysSlot}
      {usesKey && (
        <>
          {options.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Select
                dir={dir}
                value={selectedPairValue}
                disabled={busy}
                onValueChange={(value) => {
                  setSelectedPairValue(value);
                  setModel("");
                }}
              >
                <SelectTrigger aria-label={t("aiProviders.routing.providerAria", "{{capability}} provider", { capability: capabilityName })}>
                  <SelectValue placeholder={t("aiProviders.routing.chooseProvider", "Choose connected provider")} />
                </SelectTrigger>
                <SelectContent>
                  {options.map((option) => (
                    <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                dir={dir}
                value={model}
                disabled={!selectedPairValue || !selectedOption?.isConnected || selectedOption?.disabled || modelsPending || busy}
                onValueChange={setModel}
              >
                <SelectTrigger aria-label={t("aiProviders.routing.modelAria", "{{capability}} model", { capability: capabilityName })}>
                  <SelectValue placeholder={t("aiProviders.routing.chooseModel", "Choose model")} />
                </SelectTrigger>
                <SelectContent>
                  {availableModels.map((row) => (
                    <SelectItem key={row.id} value={row.model_id}>
                      {row.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t("aiProviders.routing.connectKeyFirst", "Save an AI key or sign in with a provider to choose a provider and model.")}
            </p>
          )}
          {modelsPending && (
            <p className="text-sm text-muted-foreground">
              {t("aiProviders.routing.loadingModels", "Loading models…")}
            </p>
          )}
          {modelsError && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              <span>{t("aiProviders.routing.modelsLoadError", "Could not load models for this provider.")}</span>
              <Button variant="outline" size="sm" onClick={() => void dynamicModels.refetch()}>
                {t("aiProviders.actions.retry", "Retry")}
              </Button>
            </div>
          )}
          {options.length > 0 &&
            selectedPairValue &&
            selectedOption?.isConnected &&
            !selectedOption.disabled &&
            !modelsPending &&
            !modelsError &&
            availableModels.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {t("aiProviders.routing.noModels", "No active models are available for this provider.")}
              </p>
            )}
        </>
      )}
      {mode === "user_first" && (
        <label className="flex items-start gap-2 text-sm">
          <Checkbox checked={consent} disabled={busy} onCheckedChange={(value) => setConsent(value === true)} />
          <span>
            {t("aiProviders.routing.fallbackConsent", "If my key fails or is invalid, run the request on POSTORA's providers and quota instead.")}
          </span>
        </label>
      )}
      <Button onClick={save} disabled={!valid || busy}>
        {t("aiProviders.routing.save", "Save routing")}
      </Button>
    </div>
  );
}

export function AiRoutingCard({
  gateway,
  oauthGateway,
  userId,
  onUsesKeysChange,
  keysSlot,
}: {
  gateway: AiProvidersGateway;
  oauthGateway?: UserAiOAuthGateway;
  userId: string;
  onUsesKeysChange?: (usesKeys: boolean) => void;
  /** "Your AI keys" — rendered inside the global form, above the provider/model pickers. */
  keysSlot?: ReactNode;
}) {
  const { t } = useTranslation("accounts");
  const routing = useAiRoutingPreferences(gateway, userId);
  const keys = useAiProviderKeys(gateway, userId);
  const models = useAiProviderModels(gateway);
  const oauthCapabilities = useUserAiOAuthCapabilities(oauthGateway, userId);
  const [draftModes, setDraftModes] = useState<
    Partial<Record<Capability, { prefSignature: string; mode: RoutingMode | "follow" }>>
  >({});

  const loading =
    routing.isPending ||
    keys.isPending ||
    models.isPending ||
    (Boolean(oauthGateway) && oauthCapabilities.isLoading);
  const error = routing.isError || keys.isError || models.isError;
  const oauthReadError = Boolean(oauthGateway) && oauthCapabilities.isError;

  const effectiveMode = (capability: Capability): RoutingMode | "follow" => {
    const preference = routing.data?.find((row) => row.capability === capability);
    const prefSignature = JSON.stringify(preference ?? null);
    const draft = draftModes[capability];
    return draft && draft.prefSignature === prefSignature
      ? draft.mode
      : (preference?.mode ?? (capability === "*" ? "postora_only" : "follow"));
  };
  const usesKeys = routing.isPending
    ? false
    : routing.isError || CAPABILITIES.some((capability) => isKeyMode(effectiveMode(capability)));
  // Your AI keys sits inside the global form when it uses keys; when only a
  // Chat/Agent override uses keys, it sits under the overrides instead.
  const globalUsesKeys = !routing.isPending && !routing.isError && isKeyMode(effectiveMode("*"));

  useEffect(() => {
    onUsesKeysChange?.(usesKeys);
  }, [usesKeys, onUsesKeysChange]);

  const form = (capability: Capability) => {
    const preference = routing.data?.find((row) => row.capability === capability);
    const prefSignature = JSON.stringify(preference ?? null);
    // Remount only this capability after its persisted value changes. Background
    // refetches with identical data must not erase unsaved edits in another form.
    return (
      <RoutingForm
        key={`${capability}:${JSON.stringify(preference)}`}
        capability={capability}
        preference={preference}
        keys={keys.data ?? []}
        catalogModels={models.data ?? []}
        oauthCapabilities={oauthCapabilities.data}
        gateway={gateway}
        oauthGateway={oauthGateway}
        userId={userId}
        routing={routing}
        keysSlot={capability === "*" ? keysSlot : undefined}
        onModeChange={(nextMode) =>
          setDraftModes((prev) => ({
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

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Route className="h-5 w-5" aria-hidden="true" />
          {t("aiProviders.routing.title", "Routing")}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Keep Your AI keys mounted while a read is pending or failed: unmounting
            it on each state flip would restart its query's mount retry in a loop. */}
        {loading ? (
          <>
            <Skeleton className="h-40" aria-label={t("aiProviders.routing.loading", "Loading routing")} />
            {keysSlot}
          </>
        ) : error ? (
          <>
            <div role="alert">
              {t("aiProviders.routing.loadError", "Could not load routing settings.")}{" "}
              <Button
                variant="outline"
                onClick={() => {
                  void routing.refetch();
                  void keys.refetch();
                  void models.refetch();
                  if (oauthGateway) void oauthCapabilities.refetch();
                }}
              >
                {t("aiProviders.actions.retry", "Retry")}
              </Button>
            </div>
            {keysSlot}
          </>
        ) : (
          <>
            {oauthReadError && (
              <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 p-3 text-sm">
                <span>
                  {t("aiProviders.signIn.loadError", "Could not load provider sign-in options.")}
                </span>
                <Button variant="outline" size="sm" onClick={() => void oauthCapabilities.refetch()}>
                  {t("aiProviders.actions.retry", "Retry")}
                </Button>
              </div>
            )}
            <section aria-label={t("aiProviders.routing.globalLabel", "Global routing")}>{form("*")}</section>
            {overrideCapabilities.map(({ capability, label }) => (
              <Collapsible key={capability} className="rounded-lg border p-4">
                <CollapsibleTrigger asChild>
                  <Button variant="ghost" className="w-full justify-between">
                    {label}
                    <ChevronDown className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-4">
                  <section aria-label={label}>{form(capability)}</section>
                </CollapsibleContent>
              </Collapsible>
            ))}
            {!globalUsesKeys && usesKeys && keysSlot}
          </>
        )}
      </CardContent>
    </Card>
  );
}
