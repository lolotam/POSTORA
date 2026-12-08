import { useQuery } from "@tanstack/react-query";
import {
  isCodingKeyProvider,
  type AiProvidersGateway,
  type AuthMethod,
  type ProviderCode,
  type UserAiOAuthGateway,
  type UserOAuthProviderId,
} from "../application/ports";
import { useUserAiOAuthModels } from "./useUserAiOAuth";

export function useAiProviderModels(gateway: AiProvidersGateway) {
  return useQuery({ queryKey: ["ai-provider-models"], queryFn: () => gateway.listModels() });
}

export function useAiCredentialPairModels({
  gateway,
  oauthGateway,
  userId,
  provider,
  authMethod,
  oauthProvider,
  enabled,
}: {
  gateway: AiProvidersGateway;
  oauthGateway?: UserAiOAuthGateway;
  userId: string;
  provider: ProviderCode | null;
  authMethod: AuthMethod;
  oauthProvider: UserOAuthProviderId | null;
  enabled: boolean;
}) {
  const isOAuth = authMethod === "oauth";
  const isCodingKey = !isOAuth && provider !== null && isCodingKeyProvider(provider);

  const codingQuery = useQuery({
    queryKey: ["ai-provider-models", userId, provider, "api_key"],
    queryFn: () => gateway.listModels(provider!, "api_key"),
    enabled: Boolean(enabled && isCodingKey && userId && provider),
    retry: false,
  });

  const oauthQuery = useUserAiOAuthModels(
    oauthGateway,
    userId,
    oauthProvider,
    Boolean(enabled && isOAuth && oauthProvider),
  );

  if (isOAuth) {
    return {
      requiresDynamicFetch: true,
      data: oauthQuery.data?.models ?? [],
      isPending: oauthQuery.isLoading,
      isError: oauthQuery.isError,
      refetch: oauthQuery.refetch,
    };
  }
  if (isCodingKey) {
    return {
      requiresDynamicFetch: true,
      data: codingQuery.data ?? [],
      isPending: codingQuery.isLoading,
      isError: codingQuery.isError,
      refetch: codingQuery.refetch,
    };
  }
  return {
    requiresDynamicFetch: false,
    data: [],
    isPending: false,
    isError: false,
    refetch: codingQuery.refetch,
  };
}
