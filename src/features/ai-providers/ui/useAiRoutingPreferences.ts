import { useTranslation } from "react-i18next";
import "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/hooks/use-toast";
import type { AiProvidersGateway, Capability, RoutingPreference } from "../application/ports";
import { notifyAiProviderError } from "./useAiProviderKeys";

export function useAiRoutingPreferences(gateway: AiProvidersGateway, userId: string) {
  const { t } = useTranslation("accounts");
  const client = useQueryClient();
  const queryKey = ["ai-routing-prefs", userId];
  const query = useQuery({ queryKey, queryFn: () => gateway.getPreferences(), enabled: !!userId });
  const onSuccess = () => {
    toast({ title: t("aiProviders.routing.savedToast", "Routing saved") });
    return client.invalidateQueries({ queryKey });
  };
  const save = useMutation({
    mutationFn: (pref: RoutingPreference) => gateway.upsertPreference(pref),
    onSuccess,
    onError: (error) => notifyAiProviderError(error as Error, t),
  });
  const remove = useMutation({
    mutationFn: (capability: Capability) => gateway.deletePreference(capability),
    onSuccess,
    onError: (error) => notifyAiProviderError(error as Error, t),
  });
  return { ...query, save, remove };
}
