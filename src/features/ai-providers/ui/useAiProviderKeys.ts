import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/hooks/use-toast";
import type { AiProvidersGateway, ProviderCode } from "../application/ports";

function resolveErrorDescription(error: Error, t: TFunction): string {
  switch (error.message) {
    case "AI_USER_KEY_INVALID":
      return t("aiProviders.keys.toasts.invalidKey", "That API key is invalid. Check the key and try again.");
    case "AI_PROVIDER_UNREACHABLE":
      return t("aiProviders.keys.toasts.providerUnreachable", "The provider is temporarily unreachable. Try again later.");
    case "AI_CONNECTION_REQUIRED":
      return t("aiProviders.keys.toasts.connectionRequired", "Connect a key for this provider first.");
    case "AI_ROUTING_PREFERENCE_INVALID":
      return t("aiProviders.keys.toasts.invalidRouting", "Please choose a valid provider, connection method, and model.");
    case "429":
    case "AI_RATE_LIMITED":
      return t("aiProviders.keys.toasts.rateLimited", "Too many requests. Please wait before trying again.");
    default:
      return t("aiProviders.keys.toasts.genericError", "Please try again. Your changes could not be saved.");
  }
}

export function notifyAiProviderError(error: Error, tProp?: TFunction) {
  const t = tProp ?? (((_key: string, defaultValue: string) => defaultValue) as unknown as TFunction);
  toast({
    title: t("aiProviders.keys.toasts.errorTitle", "Could not update AI settings"),
    description: resolveErrorDescription(error, t),
    variant: "destructive",
  });
}

export function useAiProviderKeys(gateway: AiProvidersGateway, userId: string) {
  const { t } = useTranslation("accounts");
  const client = useQueryClient();
  const queryKey = ["ai-provider-keys", userId];
  const query = useQuery({ queryKey, queryFn: () => gateway.listKeys(), enabled: !!userId });
  const [isSaving, setIsSaving] = useState(false);
  const invalidate = () => client.invalidateQueries({ queryKey });
  // A raw credential must never be a TanStack mutation variable or cached result.
  async function saveKey(provider: ProviderCode, key: string) {
    setIsSaving(true);
    try {
      await gateway.saveKey(provider, key);
      void invalidate();
      toast({ title: t("aiProviders.keys.toasts.saved", "AI key saved") });
    } catch (error) {
      notifyAiProviderError(error as Error, t);
      throw error;
    } finally {
      setIsSaving(false);
    }
  }
  const test = useMutation({
    mutationFn: (provider: ProviderCode) => gateway.testKey(provider),
    onSuccess: () => toast({ title: t("aiProviders.keys.toasts.verified", "AI key verified") }),
    onError: (error) => notifyAiProviderError(error as Error, t),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: (provider: ProviderCode) => gateway.deleteKey(provider),
    onSuccess: () => toast({ title: t("aiProviders.keys.toasts.removed", "AI key removed") }),
    onError: (error) => notifyAiProviderError(error as Error, t),
    onSettled: invalidate,
  });
  return { ...query, saveKey, isSaving, test, remove };
}
