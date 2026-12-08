import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  DeviceAttempt,
  UserAiOAuthGateway,
  UserOAuthConnection,
  UserOAuthProviderId,
} from "../application/ports";

export const userAiOAuthKeys = {
  capabilities: (userId: string) => ["user-ai-oauth-capabilities", userId] as const,
  models: (userId: string, provider: UserOAuthProviderId) =>
    ["user-ai-oauth-models", userId, provider] as const,
};

export function useUserAiOAuthCapabilities(
  gateway: UserAiOAuthGateway | undefined,
  userId: string,
) {
  return useQuery({
    queryKey: userAiOAuthKeys.capabilities(userId),
    queryFn: () => gateway!.capabilities(),
    enabled: Boolean(gateway && userId),
    retry: false,
  });
}

export function useStartUserAiOAuth(gateway: UserAiOAuthGateway) {
  return useMutation({
    mutationFn: (provider: UserOAuthProviderId) => gateway.start(provider),
  });
}

export function useFinishUserAiOAuth(gateway: UserAiOAuthGateway, userId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, pasted }: { provider: UserOAuthProviderId; pasted: string }) =>
      gateway.finish(provider, pasted),
    onSuccess: (_res, { provider }) => {
      void client.invalidateQueries({ queryKey: userAiOAuthKeys.capabilities(userId) });
      void client.invalidateQueries({ queryKey: userAiOAuthKeys.models(userId, provider) });
    },
  });
}

export function useStartDeviceUserAiOAuth(gateway: UserAiOAuthGateway) {
  return useMutation({
    mutationFn: (provider: UserOAuthProviderId) => gateway.startDevice(provider),
  });
}

export function usePollDeviceUserAiOAuth(gateway: UserAiOAuthGateway, userId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, attempt }: { provider: UserOAuthProviderId; attempt: string }) =>
      gateway.poll(provider, attempt),
    onSuccess: (result, { provider }) => {
      if (result.status === "connected") {
        void client.invalidateQueries({ queryKey: userAiOAuthKeys.capabilities(userId) });
        void client.invalidateQueries({ queryKey: userAiOAuthKeys.models(userId, provider) });
      }
    },
  });
}

export function useCancelDeviceUserAiOAuth(gateway: UserAiOAuthGateway) {
  return useMutation({
    mutationFn: ({ provider, attempt }: { provider: UserOAuthProviderId; attempt?: string }) =>
      gateway.cancelDevice(provider, attempt),
  });
}

export function useDisconnectUserAiOAuth(gateway: UserAiOAuthGateway, userId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (provider: UserOAuthProviderId) => gateway.disconnect(provider),
    onSuccess: (_res, provider) => {
      void client.invalidateQueries({ queryKey: userAiOAuthKeys.capabilities(userId) });
      client.removeQueries({ queryKey: userAiOAuthKeys.models(userId, provider) });
    },
  });
}

export function useTestUserAiOAuth(gateway: UserAiOAuthGateway, userId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, modelId }: { provider: UserOAuthProviderId; modelId?: string }) =>
      gateway.test(provider, modelId),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: userAiOAuthKeys.capabilities(userId) });
    },
  });
}

export function useUserAiOAuthModels(
  gateway: UserAiOAuthGateway | undefined,
  userId: string,
  provider: UserOAuthProviderId | null,
  enabled = true,
) {
  return useQuery({
    queryKey: provider ? userAiOAuthKeys.models(userId, provider) : ["user-ai-oauth-models", userId, "none"],
    queryFn: () => gateway!.listModels(provider!),
    enabled: Boolean(gateway && userId && provider && enabled),
    retry: false,
  });
}

const TERMINAL_DEVICE_ERRORS = new Set([
  "state_expired",
  "state_mismatch",
  "flag_off",
  "provider_disabled",
  "unknown_provider",
  "unauthenticated",
  "service_role_token",
]);

export type DevicePollingStatus = "idle" | "polling" | "connected" | "expired" | "denied" | "error";

export interface DevicePollingState {
  status: DevicePollingStatus;
  intervalSec: number;
  errorCode: string | null;
  errorMessage: string | null;
}

export function useDeviceCodePolling({
  gateway,
  userId,
  provider,
  attempt,
  onConnected,
}: {
  gateway: UserAiOAuthGateway;
  userId: string;
  provider: UserOAuthProviderId | null;
  attempt: DeviceAttempt | null;
  onConnected?: (connection: UserOAuthConnection) => void;
}) {
  const poll = usePollDeviceUserAiOAuth(gateway, userId);
  const cancelMutation = useCancelDeviceUserAiOAuth(gateway);
  const pollRef = useRef(poll.mutateAsync);
  pollRef.current = poll.mutateAsync;
  const cancelMutateRef = useRef(cancelMutation.mutateAsync);
  cancelMutateRef.current = cancelMutation.mutateAsync;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const epochRef = useRef(0);

  const [state, setState] = useState<DevicePollingState>({
    status: "idle",
    intervalSec: 5,
    errorCode: null,
    errorMessage: null,
  });

  useEffect(() => {
    if (!attempt || !provider) {
      setState({ status: "idle", intervalSec: 5, errorCode: null, errorMessage: null });
      return;
    }

    const expiresAtMs = Date.parse(attempt.expires_at);
    if (!Number.isFinite(expiresAtMs) || Date.now() >= expiresAtMs) {
      setState({
        status: "expired",
        intervalSec: attempt.interval,
        errorCode: "state_expired",
        errorMessage: null,
      });
      return;
    }

    let cancelled = false;
    let timerId: number | undefined;
    let currentIntervalSec = Math.max(1, attempt.interval);
    let consecutiveErrors = 0;
    const epoch = ++epochRef.current;

    setState({
      status: "polling",
      intervalSec: currentIntervalSec,
      errorCode: null,
      errorMessage: null,
    });

    const schedule = (delaySec: number) => {
      if (cancelled || epochRef.current !== epoch) return;
      const remainingMs = expiresAtMs - Date.now();
      if (remainingMs <= 0) {
        setState((prev) => ({ ...prev, status: "expired", errorCode: "state_expired" }));
        return;
      }
      const waitMs = Math.min(delaySec * 1000, remainingMs);
      timerId = window.setTimeout(() => {
        void runPoll();
      }, waitMs);
    };

    const runPoll = async () => {
      if (cancelled || epochRef.current !== epoch) return;
      if (Date.now() >= expiresAtMs) {
        setState((prev) => ({ ...prev, status: "expired", errorCode: "state_expired" }));
        return;
      }
      try {
        const result = await pollRef.current({ provider, attempt: attempt.attempt });
        if (cancelled || epochRef.current !== epoch) return;
        if (result.status === "connected") {
          setState((prev) => ({ ...prev, status: "connected", errorCode: null, errorMessage: null }));
          onConnectedRef.current?.(result.connection);
          return;
        }
        if (result.status === "expired" || result.status === "denied") {
          setState((prev) => ({
            ...prev,
            status: result.status,
            errorCode: result.status,
            errorMessage: result.message,
          }));
          return;
        }
        consecutiveErrors = 0;
        if (result.status === "slow_down") {
          currentIntervalSec = Math.min(
            60,
            Math.max(currentIntervalSec + 5, Math.ceil(currentIntervalSec * 1.5)),
          );
        } else if (result.status === "pending") {
          currentIntervalSec = Math.max(1, result.interval);
        }
        setState((prev) => ({ ...prev, status: "polling", intervalSec: currentIntervalSec }));
        schedule(currentIntervalSec);
      } catch (err) {
        if (cancelled || epochRef.current !== epoch) return;
        const code = (err as { code?: string } | null)?.code ??
          (err instanceof Error ? err.message : "exchange_failed");
        if (TERMINAL_DEVICE_ERRORS.has(code)) {
          setState((prev) => ({
            ...prev,
            status: code === "state_expired" ? "expired" : "error",
            errorCode: code,
            errorMessage: null,
          }));
          return;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) {
          setState((prev) => ({ ...prev, status: "error", errorCode: code, errorMessage: null }));
          return;
        }
        const backoffSec = code === "429" || code === "rate_limited"
          ? Math.min(60, currentIntervalSec + 5)
          : Math.min(30, currentIntervalSec + consecutiveErrors * 2);
        currentIntervalSec = backoffSec;
        setState((prev) => ({ ...prev, status: "polling", intervalSec: currentIntervalSec }));
        schedule(backoffSec);
      }
    };

    schedule(currentIntervalSec);

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [attempt, provider]);

  const cancel = useCallback(async () => {
    epochRef.current += 1;
    setState({ status: "idle", intervalSec: 5, errorCode: null, errorMessage: null });
    if (provider && attempt) {
      await cancelMutateRef.current({ provider, attempt: attempt.attempt }).catch(() => {});
    }
  }, [attempt, provider]);

  return { ...state, cancel };
}
