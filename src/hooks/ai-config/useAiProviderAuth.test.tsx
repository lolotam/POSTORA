import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke } },
}));

import { aiProviderAuthGateway, INVALID_RESPONSE } from "@/features/ai-providers/infrastructure/aiProviderAuthGateway";
import {
  useAiProviderAuthCapabilities,
  useDisconnectAiOAuth,
  useFinishAiOAuth,
  usePollAiOAuth,
  useStartAiOAuth,
  useStartDeviceAiOAuth,
} from "./useAiProviderAuth";

function queryWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  return { client, wrapper: Wrapper };
}

describe("aiProviderAuthGateway", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("invokes ai-provider-auth with the start action body", async () => {
    invoke.mockResolvedValue({
      data: { authorize_url: "https://claude.ai/oauth/authorize?code=1" },
      error: null,
    });

    const result = await aiProviderAuthGateway.start("anthropic");

    expect(invoke).toHaveBeenCalledWith("ai-provider-auth", {
      body: { action: "start", oauth_provider: "anthropic" },
    });
    // An answer without flow comes from an edge function older than the
    // callback flow, so it is the paste flow.
    expect(result).toEqual({ authorize_url: "https://claude.ai/oauth/authorize?code=1", flow: "pkce_paste" });
  });

  it("sends the pasted address on finish", async () => {
    invoke.mockResolvedValue({ data: { status: "connected", account_label: null }, error: null });

    await aiProviderAuthGateway.finish("openai-codex", "http://localhost:1455/auth/callback?code=c&state=s");

    expect(invoke).toHaveBeenCalledWith("ai-provider-auth", {
      body: { action: "finish", oauth_provider: "openai-codex", pasted: "http://localhost:1455/auth/callback?code=c&state=s" },
    });
  });

  it("throws the server error message when the function refuses", async () => {
    const context = new Response(JSON.stringify({ error: "invalid_state" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    invoke.mockResolvedValue({ data: null, error: { context } });

    await expect(aiProviderAuthGateway.finish("anthropic", "code#state")).rejects.toThrow("invalid_state");
  });

  it.each([
    ["a capabilities answer without the provider list", "capabilities", { enabled: true }],
    ["a start answer whose authorize_url is not a URL", "start", { authorize_url: "not a url" }],
  ])("rejects %s instead of handing it to the UI", async (_label, action, data) => {
    invoke.mockResolvedValue({ data, error: null });

    const call = action === "start"
      ? aiProviderAuthGateway.start("anthropic")
      : aiProviderAuthGateway.capabilities();

    await expect(call).rejects.toThrow(INVALID_RESPONSE);
  });

  it("falls back to a generic message when the server sent no envelope", async () => {
    invoke.mockResolvedValue({ data: null, error: { message: "Edge Function returned a non-2xx status code" } });

    await expect(aiProviderAuthGateway.capabilities()).rejects.toThrow("AI_PROVIDER_AUTH_REQUEST_FAILED");
  });
});

describe("useAiProviderAuth", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("reads the capabilities under the ai-provider-auth query key", async () => {
    invoke.mockResolvedValue({
      data: { enabled: false, providers: [] },
      error: null,
    });
    const { wrapper } = queryWrapper();

    const { result } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({ enabled: false, providers: [] });
  });

  it("invalidates the capabilities query after a start", async () => {
    invoke.mockResolvedValue({ data: { authorize_url: "https://claude.ai/oauth/authorize" }, error: null });
    const { client, wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useStartAiOAuth(), { wrapper });
    await result.current.mutateAsync("anthropic");

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-auth"] });
  });

  it("invalidates ai-config as well when a subscription is disconnected", async () => {
    invoke.mockResolvedValue({ data: { status: "not_connected" }, error: null });
    const { client, wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useDisconnectAiOAuth(), { wrapper });
    await result.current.mutateAsync("anthropic");

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-auth"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
  });

  it("marks the subscription disconnected in the cache even if the refetch then fails", async () => {
    const { client, wrapper } = queryWrapper();
    const claude = {
      provider_code: "claude", oauth_provider: "anthropic", name: "Anthropic", active: true,
      status: "connected", account_label: "me@example.com", expires_at: null, models: [], flow: "pkce_paste",
    };
    client.setQueryData(["ai-provider-auth"], { enabled: true, providers: [claude] });
    invoke
      .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null })
      .mockRejectedValue(new Error("network down"));

    const { result } = renderHook(() => useDisconnectAiOAuth(), { wrapper });
    await result.current.mutateAsync("anthropic");

    expect(client.getQueryData<{ providers: Array<{ status: string }> }>(["ai-provider-auth"])?.providers[0].status)
      .toBe("not_connected");
  });

  it("invalidates the model catalogue after a finished login", async () => {
    invoke.mockResolvedValue({ data: { status: "connected", account_label: null }, error: null });
    const { client, wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result } = renderHook(() => useFinishAiOAuth(), { wrapper });
    await result.current.mutateAsync({ provider: "anthropic", pasted: "code#state" });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-auth"] });
    // The model list the provider dialog shows comes from the catalogue, so a
    // finished login has to read it again.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
  });

  it("calls start_device and invalidates caches only once poll returns connected", async () => {
    invoke
      .mockResolvedValueOnce({
        data: {
          attempt_id: "att-1",
          verification_uri: "https://auth.openai.com/codex/device",
          user_code: "ABCD-1234",
          interval_sec: 5,
          expires_at: "2026-12-01T00:15:00.000Z",
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { status: "pending", interval_sec: 5 }, error: null })
      .mockResolvedValueOnce({ data: { status: "connected", account_label: "dev@example.com" }, error: null });

    const { client, wrapper } = queryWrapper();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const { result: startHook } = renderHook(() => useStartDeviceAiOAuth(), { wrapper });
    const started = await startHook.current.mutateAsync("openai-codex");
    expect(started.user_code).toBe("ABCD-1234");
    expect(invoke).toHaveBeenCalledWith("ai-provider-auth", {
      body: { action: "start_device", oauth_provider: "openai-codex" },
    });

    const { result: pollHook } = renderHook(() => usePollAiOAuth(), { wrapper });
    await pollHook.current.mutateAsync({ provider: "openai-codex", attemptId: "att-1" });
    expect(invalidate).not.toHaveBeenCalled();

    await pollHook.current.mutateAsync({ provider: "openai-codex", attemptId: "att-1" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-auth"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
  });

  it("Issue #567: boundedly polls capabilities after login until background model sync finishes, then invalidates catalog queries", async () => {
    vi.useFakeTimers();
    try {
      const capBefore = {
        enabled: true,
        providers: [
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: "not_connected",
            account_label: null,
            expires_at: null,
            models: [],
            models_synced_at: null,
            models_error: null,
            flow: "device_code",
          },
        ],
      };
      const capSyncing = {
        enabled: true,
        providers: [{ ...capBefore.providers[0], status: "connected", models_synced_at: null }],
      };
      const capSynced = {
        enabled: true,
        providers: [
          {
            ...capBefore.providers[0],
            status: "connected",
            models: ["kimi-k2-thinking"],
            models_synced_at: "2026-12-01T00:00:03.000Z",
          },
        ],
      };

      invoke
        .mockResolvedValueOnce({ data: capBefore, error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockResolvedValueOnce({ data: capSyncing, error: null })
        .mockResolvedValueOnce({ data: capSynced, error: null });

      const { client, wrapper } = queryWrapper();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const flush = async () => {
        await act(async () => {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
        });
      };

      const { result: capsHook } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await flush();
      expect(capsHook.current.isSuccess).toBe(true);
      expect(capsHook.current.data?.providers[0].status).toBe("not_connected");

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });
      await flush();

      // First immediate refetch still sees models_synced_at: null (sync running in background).
      expect(capsHook.current.data?.providers[0].status).toBe("connected");
      expect(capsHook.current.data?.providers[0].models_synced_at).toBeNull();
      invalidate.mockClear();

      // Bounded poll picks up the finished background sync and invalidates catalog queries.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      await flush();
      expect(capsHook.current.data?.providers[0].models_synced_at).toBe("2026-12-01T00:00:03.000Z");
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });

      // Polling stops once models_synced_at has advanced.
      const callsAtCompletion = invoke.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(invoke.mock.calls.length).toBe(callsAtCompletion);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #567 round 2: cold-cache watch seeds baseline from first read, survives transient errors, and runs without mounted observer", async () => {
    vi.useFakeTimers();
    try {
      const makeCaps = (syncedAt: string | null, modelsError: string | null = null) => ({
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: ["openai/gpt-4o"],
            models_synced_at: syncedAt,
            models_error: modelsError,
            flow: "pkce_callback",
          },
        ],
      });

      const oldSyncedAt = "2026-12-01T00:00:00.000Z";
      const freshSyncedAt = "2026-12-01T00:00:08.000Z";

      // Sequence with NO mounted capabilities observer (e.g. AiOpenRouterCallback / closed dialog):
      // 1) finishLogin succeeds -> starts QueryClient-scoped timer with baselineKnown=false.
      // 2) poll 1 (t=2s): cold cache returns existing oldSyncedAt -> seeds baseline, must NOT complete.
      // 3) poll 2 (t=4s): transient models_error -> must NOT terminate watch.
      // 4) poll 3 (t=6s): transient gateway rejection -> must NOT terminate watch.
      // 5) poll 4 (t=8s): models_synced_at advances to freshSyncedAt -> completes, invalidates, stops.
      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockResolvedValueOnce({ data: makeCaps(oldSyncedAt, null), error: null })
        .mockResolvedValueOnce({ data: makeCaps(oldSyncedAt, "model_catalog_read_failed"), error: null })
        .mockResolvedValueOnce({ data: null, error: { message: "transient network error" } })
        .mockResolvedValueOnce({ data: makeCaps(freshSyncedAt, null), error: null });

      const { client, wrapper } = queryWrapper();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });
      invalidate.mockClear();

      // Poll 1: seeds baseline with oldSyncedAt, invalidates catalog queries on seed, and keeps polling.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      invalidate.mockClear();

      // Poll 2: transient models_error keeps the watch running.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["ai-config"] });

      // Poll 3: transient gateway rejection keeps the watch running.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invoke).toHaveBeenCalledTimes(4);
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["ai-config"] });

      // Poll 4: models_synced_at advances -> invalidates catalog queries and stops polling.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invoke).toHaveBeenCalledTimes(5);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-chat-list-policy"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-health"] });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invoke).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #567 round 3 (AEsRT): does not seed cold-cache baseline from a read with models_error", async () => {
    vi.useFakeTimers();
    try {
      const makeCaps = (syncedAt: string | null, modelsError: string | null = null) => ({
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: ["openai/gpt-4o"],
            models_synced_at: syncedAt,
            models_error: modelsError,
            flow: "pkce_callback",
          },
        ],
      });

      const oldSyncedAt = "2026-12-01T00:00:00.000Z";
      const newSyncedAt = "2026-12-01T00:00:08.000Z";

      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockResolvedValueOnce({ data: makeCaps(null, "model_catalog_read_failed"), error: null })
        .mockResolvedValueOnce({ data: makeCaps(oldSyncedAt, null), error: null })
        .mockResolvedValueOnce({ data: makeCaps(newSyncedAt, null), error: null });

      const { client, wrapper } = queryWrapper();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });
      invalidate.mockClear();

      // Poll 1: models_error + null must NOT seed baseline or invalidate.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["ai-config"] });

      // Poll 2: first healthy snapshot seeds baseline with oldSyncedAt and invalidates, without stopping watch.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      invalidate.mockClear();

      // Poll 3: newSyncedAt advances beyond oldSyncedAt -> invalidates again and exits.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-chat-list-policy"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-health"] });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invoke).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #567 round 3 (AEsRW): cold-cache watch invalidates on seed and once more on exit when timestamp never changes", async () => {
    vi.useFakeTimers();
    try {
      const syncedAt = "2026-12-01T00:00:01.000Z";
      const freshCaps = {
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: ["openai/gpt-4o"],
            models_synced_at: syncedAt,
            models_error: null,
            flow: "pkce_callback",
          },
        ],
      };

      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockResolvedValue({ data: freshCaps, error: null });

      const { client, wrapper } = queryWrapper();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });
      invalidate.mockClear();

      // Poll 1: cold-cache seed invalidates immediately.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      invalidate.mockClear();

      // Polls 2..4 see unchanged timestamp -> no intermediate invalidations.
      for (let i = 0; i < 3; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
      }
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["ai-config"] });

      // Poll 5 reaches remainingPolls <= 0 -> runs one final invalidation before exiting.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-chat-list-policy"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-provider-health"] });
      const callsAtExit = invoke.mock.calls.length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invoke).toHaveBeenCalledTimes(callsAtExit);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #567 round 3 (AEsRY): in-flight background capabilities read resolving after disconnect keeps not_connected", async () => {
    vi.useFakeTimers();
    try {
      const connectedCaps = {
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: ["openai/gpt-4o"],
            models_synced_at: null,
            models_error: null,
            flow: "pkce_callback",
          },
        ],
      };

      let resolveInFlightCaps!: (value: { data: unknown; error: null }) => void;
      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveInFlightCaps = resolve;
            }),
        )
        .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null });

      const { client, wrapper } = queryWrapper();
      client.setQueryData(["ai-provider-auth"], connectedCaps);
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      const { result: disconnectHook } = renderHook(() => useDisconnectAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });

      // Trigger poll 1 so a capabilities read is in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      // Disconnect while the background capabilities read is still in flight.
      await act(async () => {
        await disconnectHook.current.mutateAsync("openrouter");
      });
      expect(
        client.getQueryData<{ providers: Array<{ status: string }> }>(["ai-provider-auth"])?.providers[0].status,
      ).toBe("not_connected");

      // Resolve the stale in-flight read with "connected"; epoch fence must ignore it.
      await act(async () => {
        resolveInFlightCaps({ data: connectedCaps, error: null });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        client.getQueryData<{ providers: Array<{ status: string }> }>(["ai-provider-auth"])?.providers[0].status,
      ).toBe("not_connected");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675: an observer read that started before a background poll cannot overwrite the poll's newer catalogue", async () => {
    vi.useFakeTimers();
    try {
      const provider = {
        provider_code: "moonshot",
        oauth_provider: "kimi-coding",
        name: "Kimi Code",
        active: true,
        status: "not_connected",
        account_label: null,
        expires_at: null,
        models: [] as string[],
        models_synced_at: null as string | null,
        models_error: null,
        flow: "device_code",
      };
      const syncedAt = "2026-12-01T00:00:03.000Z";
      const capBefore = { enabled: true, providers: [provider] };
      const capSyncing = { enabled: true, providers: [{ ...provider, status: "connected" }] };
      const capSynced = {
        enabled: true,
        providers: [{ ...provider, status: "connected", models: ["kimi-k2-thinking"], models_synced_at: syncedAt }],
      };

      let resolveObserverRead!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: capBefore, error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveObserverRead = resolve; }))
        .mockResolvedValueOnce({ data: capSynced, error: null });

      const { client, wrapper } = queryWrapper();
      const flush = async () => {
        await act(async () => {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
        });
      };
      const cachedSyncedAt = () =>
        client.getQueryData<typeof capSynced>(["ai-provider-auth"])?.providers[0].models_synced_at;

      const { result: capsHook } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await flush();
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });
      await flush();
      // The observer's refetch after sign-in is still in flight.
      expect(invoke).toHaveBeenCalledTimes(3);

      // The background poll starts later, reads the finished sync, and caches it.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      await flush();
      expect(cachedSyncedAt()).toBe(syncedAt);

      // The older observer read resolves last and must not replace the newer catalogue.
      await act(async () => {
        resolveObserverRead({ data: capSyncing, error: null });
      });
      await flush();
      expect(cachedSyncedAt()).toBe(syncedAt);
      expect(capsHook.current.data?.providers[0].models_synced_at).toBe(syncedAt);

      const callsAtCompletion = invoke.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(invoke.mock.calls.length).toBe(callsAtCompletion);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675: a stale snapshot from provider A's poll cannot retire provider B's new watch", async () => {
    vi.useFakeTimers();
    try {
      const capsWith = (openrouterSyncedAt: string, kimiSyncedAt: string) => ({
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: ["openai/gpt-4o"],
            models_synced_at: openrouterSyncedAt,
            models_error: null,
            flow: "pkce_callback",
          },
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: "connected",
            account_label: "kimi-user",
            expires_at: null,
            models: ["kimi-k2-thinking"],
            models_synced_at: kimiSyncedAt,
            models_error: null,
            flow: "device_code",
          },
        ],
      });
      const openrouterAt = "2026-12-01T00:00:00.000Z";
      const kimiAt = "2026-12-01T00:00:10.000Z";
      const kimiOlderAt = "2026-12-01T00:00:05.000Z";
      const kimiNewerAt = "2026-12-01T00:00:20.000Z";

      let resolvePollA!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollA = resolve; }))
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null });

      // No capabilities observer is mounted; the cache already holds both providers.
      const { client, wrapper } = queryWrapper();
      client.setQueryData(["ai-provider-auth"], capsWith(openrouterAt, kimiAt));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });
      // Provider A's first poll starts and stays in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      // Provider B signs in while A's read is still running.
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });
      invalidate.mockClear();

      // A's read returns a snapshot older than B's new baseline.
      await act(async () => {
        resolvePollA({ data: capsWith(openrouterAt, kimiOlderAt), error: null });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["ai-config"] });
      const cachedKimi = client
        .getQueryData<ReturnType<typeof capsWith>>(["ai-provider-auth"])
        ?.providers.find((p) => p.oauth_provider === "kimi-coding");
      expect(cachedKimi?.models_synced_at).toBe(kimiAt);

      // B's watch is still alive: its next poll sees B's real sync finish.
      invoke.mockResolvedValue({ data: capsWith(openrouterAt, kimiNewerAt), error: null });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_100);
      });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 2: settling older observer and newer poll in the same turn keeps the newer catalogue", async () => {
    vi.useFakeTimers();
    try {
      const provider = {
        provider_code: "moonshot",
        oauth_provider: "kimi-coding",
        name: "Kimi Code",
        active: true,
        status: "not_connected",
        account_label: null,
        expires_at: null,
        models: [] as string[],
        models_synced_at: null as string | null,
        models_error: null,
        flow: "device_code",
      };
      const syncedAt = "2026-12-01T00:00:05.000Z";
      const capBefore = { enabled: true, providers: [provider] };
      const capSyncing = { enabled: true, providers: [{ ...provider, status: "connected" }] };
      const capSynced = {
        enabled: true,
        providers: [{ ...provider, status: "connected", models: ["kimi-k2-thinking"], models_synced_at: syncedAt }],
      };

      let resolveObserverRead!: (value: unknown) => void;
      let resolvePollRead!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: capBefore, error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveObserverRead = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollRead = resolve; }));

      const { client, wrapper } = queryWrapper();
      const flush = async () => {
        await act(async () => {
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
          await Promise.resolve();
          await vi.advanceTimersByTimeAsync(1);
        });
      };

      const { result: capsHook } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await flush();
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });
      await flush();

      // Start the background poll so both gateway reads are simultaneously in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(4);

      // Settle both reads synchronously in the same turn before promise continuations flush.
      await act(async () => {
        resolveObserverRead({ data: capSyncing, error: null });
        resolvePollRead({ data: capSynced, error: null });
      });
      await flush();

      expect(
        client.getQueryData<typeof capSynced>(["ai-provider-auth"])?.providers[0].models_synced_at,
      ).toBe(syncedAt);
      expect(capsHook.current.data?.providers[0].models_synced_at).toBe(syncedAt);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 2: concurrent multi-provider sync polls both publish their completed rows and retire cleanly", async () => {
    vi.useFakeTimers();
    try {
      const capsWith = (openrouterSyncedAt: string | null, kimiSyncedAt: string | null) => ({
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: openrouterSyncedAt ? ["openai/gpt-4o"] : [],
            models_synced_at: openrouterSyncedAt,
            models_error: null,
            flow: "pkce_callback",
          },
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: "connected",
            account_label: "kimi-user",
            expires_at: null,
            models: kimiSyncedAt ? ["kimi-k2-thinking"] : [],
            models_synced_at: kimiSyncedAt,
            models_error: null,
            flow: "device_code",
          },
        ],
      });
      const baseA = "2026-12-01T00:00:00.000Z";
      const baseB = "2026-12-01T00:00:01.000Z";
      const syncedA = "2026-12-01T00:00:10.000Z";
      const syncedB = "2026-12-01T00:00:12.000Z";

      let resolvePollA!: (value: unknown) => void;
      let resolvePollB!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollA = resolve; }))
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollB = resolve; }));

      const { client, wrapper } = queryWrapper();
      client.setQueryData(["ai-provider-auth"], capsWith(baseA, baseB));
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      // Provider B signs in while A's poll is in flight, then B's poll starts too.
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(4);

      // A's poll resolves with A's completed sync (carrying stale baseB for B).
      await act(async () => {
        resolvePollA({ data: capsWith(syncedA, baseB), error: null });
        await vi.advanceTimersByTimeAsync(1);
      });
      // B's poll resolves with B's completed sync.
      await act(async () => {
        resolvePollB({ data: capsWith(syncedA, syncedB), error: null });
        await vi.advanceTimersByTimeAsync(1);
      });

      const cached = client.getQueryData<ReturnType<typeof capsWith>>(["ai-provider-auth"]);
      expect(cached?.providers.find((p) => p.oauth_provider === "openrouter")?.models_synced_at).toBe(syncedA);
      expect(cached?.providers.find((p) => p.oauth_provider === "kimi-coding")?.models_synced_at).toBe(syncedB);

      const callsAfterBoth = invoke.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8_000);
      });
      expect(invoke.mock.calls.length).toBe(callsAfterBoth);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 2: cold-cache observer re-reads under the new epoch when sign-in races the initial fetch", async () => {
    vi.useFakeTimers();
    try {
      const disconnectedCap = {
        enabled: true,
        providers: [
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: "not_connected",
            account_label: null,
            expires_at: null,
            models: [] as string[],
            models_synced_at: null as string | null,
            models_error: null,
            flow: "device_code",
          },
        ],
      };
      const connectedCap = {
        enabled: true,
        providers: [
          {
            ...disconnectedCap.providers[0],
            status: "connected",
            account_label: "kimi-user",
            models: ["kimi-k2-thinking"],
            models_synced_at: "2026-12-01T00:00:04.000Z",
          },
        ],
      };

      let resolveInitialColdRead!: (value: unknown) => void;
      invoke
        .mockImplementationOnce(() => new Promise((resolve) => { resolveInitialColdRead = resolve; }))
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockResolvedValueOnce({ data: connectedCap, error: null });

      const { client, wrapper } = queryWrapper();
      const { result: capsHook } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });

      // Sign-in finishes while the initial cold-cache capabilities query is still pending.
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });

      // Resolve the pre-login initial read; cold-cache epoch fence must discard it and re-read.
      await act(async () => {
        resolveInitialColdRead({ data: disconnectedCap, error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(capsHook.current.data?.providers[0].status).toBe("connected");
      expect(
        client.getQueryData<typeof connectedCap>(["ai-provider-auth"])?.providers[0].status,
      ).toBe("connected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 3: omitted providers advance their sequence watermark so stale responses cannot resurrect them", async () => {
    const provA = {
      provider_code: "openrouter",
      oauth_provider: "openrouter",
      name: "OpenRouter",
      active: true,
      status: "connected",
      account_label: "or-user",
      expires_at: null,
      models: ["openai/gpt-4o"],
      models_synced_at: "2026-12-01T00:00:00.000Z",
      models_error: null,
      flow: "pkce_callback",
    };
    const provB = {
      provider_code: "moonshot",
      oauth_provider: "kimi-coding",
      name: "Kimi Code",
      active: true,
      status: "connected",
      account_label: "kimi-user",
      expires_at: null,
      models: ["kimi-k2-thinking"],
      models_synced_at: "2026-12-01T00:00:00.000Z",
      models_error: null,
      flow: "device_code",
    };

    vi.useFakeTimers();
    try {
      let resolveStaleObserver!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: { enabled: true, providers: [provA, provB] }, error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleObserver = resolve; }))
        .mockResolvedValueOnce({ data: { enabled: true, providers: [provA] }, error: null });

      const { client, wrapper } = queryWrapper();
      const { result: capsHook } = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(capsHook.current.data?.providers).toHaveLength(2);

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });

      // Newer background poll omits kimi-coding and publishes first.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(
        client.getQueryData<{ providers: Array<{ oauth_provider: string }> }>(["ai-provider-auth"])?.providers.map(
          (p) => p.oauth_provider,
        ),
      ).toEqual(["openrouter"]);

      // Older observer read carrying kimi-coding resolves afterwards and must not resurrect it.
      await act(async () => {
        resolveStaleObserver({ data: { enabled: true, providers: [provA, provB] }, error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(capsHook.current.data?.providers.map((p) => p.oauth_provider)).toEqual(["openrouter"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 3: disconnecting provider B while an observer fetch is pending does not revert provider A's completed sync", async () => {
    vi.useFakeTimers();
    try {
      const capsWith = (aSynced: string | null, bStatus: string) => ({
        enabled: true,
        providers: [
          {
            provider_code: "openrouter",
            oauth_provider: "openrouter",
            name: "OpenRouter",
            active: true,
            status: "connected",
            account_label: "or-user",
            expires_at: null,
            models: aSynced ? ["openai/gpt-4o"] : [],
            models_synced_at: aSynced,
            models_error: null,
            flow: "pkce_callback",
          },
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: bStatus,
            account_label: bStatus === "connected" ? "kimi-user" : null,
            expires_at: null,
            models: [],
            models_synced_at: null,
            models_error: null,
            flow: "device_code",
          },
        ],
      });
      const syncedA = "2026-12-01T00:00:09.000Z";

      let resolveStalledObserver!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: capsWith(null, "connected"), error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveStalledObserver = resolve; }))
        .mockResolvedValueOnce({ data: capsWith(syncedA, "connected"), error: null })
        .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null })
        .mockResolvedValueOnce({ data: null, error: { message: "refetch failed" } });

      const { client, wrapper } = queryWrapper();
      renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      const { result: disconnectHook } = renderHook(() => useDisconnectAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });

      // Poll publishes A's completed sync while the observer refetch is still pending.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(
        client.getQueryData<ReturnType<typeof capsWith>>(["ai-provider-auth"])?.providers[0].models_synced_at,
      ).toBe(syncedA);

      // Disconnecting B cancels queries ({ revert: false }), patches B, and follow-up refetch fails.
      await act(async () => {
        await disconnectHook.current.mutateAsync("kimi-coding");
        resolveStalledObserver({ data: capsWith(null, "connected"), error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const finalCache = client.getQueryData<ReturnType<typeof capsWith>>(["ai-provider-auth"]);
      expect(finalCache?.providers[0].models_synced_at).toBe(syncedA);
      expect(finalCache?.providers[1].status).toBe("not_connected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 3: cancelled observer reads neither publish to the cache nor advance sync watches", async () => {
    vi.useFakeTimers();
    try {
      const capInitial = {
        enabled: true,
        providers: [
          {
            provider_code: "moonshot",
            oauth_provider: "kimi-coding",
            name: "Kimi Code",
            active: true,
            status: "connected",
            account_label: "kimi-user",
            expires_at: null,
            models: [],
            models_synced_at: "2026-12-01T00:00:00.000Z",
            models_error: null,
            flow: "device_code",
          },
        ],
      };
      const capCancelledSynced = {
        enabled: true,
        providers: [{ ...capInitial.providers[0], models_synced_at: "2026-12-01T00:00:05.000Z" }],
      };

      let resolveCancelledRead!: (value: unknown) => void;
      invoke
        .mockResolvedValueOnce({ data: capInitial, error: null })
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveCancelledRead = resolve; }));

      const { client, wrapper } = queryWrapper();
      renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });

      // Cancel the in-flight observer refetch, then let its underlying gateway call resolve.
      await act(async () => {
        await client.cancelQueries({ queryKey: ["ai-provider-auth"] }, { revert: false });
        resolveCancelledRead({ data: capCancelledSynced, error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

    expect(
      client.getQueryData<typeof capInitial>(["ai-provider-auth"])?.providers[0].models_synced_at,
    ).toBe("2026-12-01T00:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 4: unmounting the last observer while a refetch is pending does not revert a newer poll snapshot, and omitted providers stay fenced across cold absence", async () => {
    vi.useFakeTimers();
    try {
      const provA = {
        provider_code: "openrouter",
        oauth_provider: "openrouter",
        name: "OpenRouter",
        active: true,
        status: "connected",
        account_label: "or-user",
        expires_at: null,
        models: [] as string[],
        models_synced_at: null as string | null,
        models_error: null,
        flow: "pkce_callback",
      };
      const provB = {
        provider_code: "moonshot",
        oauth_provider: "kimi-coding",
        name: "Kimi Code",
        active: true,
        status: "connected",
        account_label: "kimi-user",
        expires_at: null,
        models: ["kimi-k2-thinking"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "device_code",
      };
      const syncedA = "2026-12-01T00:00:08.000Z";

      let resolveRefetch!: (value: unknown) => void;
      invoke
        // 1. Initial cold-cache read omits kimi-coding (absent from cache + watch map)
        .mockResolvedValueOnce({ data: { enabled: true, providers: [provA] }, error: null })
        // 2. Finish openrouter
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        // 3. Stalled observer refetch triggered by finish invalidation (will carry stale kimi-coding + unsynced provA)
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRefetch = resolve; }))
        // 4. Newer background poll completes openrouter sync and still omits kimi-coding
        .mockResolvedValueOnce({
          data: {
            enabled: true,
            providers: [{ ...provA, models: ["openai/gpt-4o"], models_synced_at: syncedA }],
          },
          error: null,
        });

      const { client, wrapper } = queryWrapper();
      const observerMount = renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });

      // Background poll publishes syncedA and advances omission watermarks for all known providers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(
        client.getQueryData<{ providers: Array<{ oauth_provider: string; models_synced_at: string | null }> }>([
          "ai-provider-auth",
        ])?.providers,
      ).toEqual([expect.objectContaining({ oauth_provider: "openrouter", models_synced_at: syncedA })]);

      // Unmount the last observer while the older refetch is still pending: must NOT revert syncedA!
      act(() => {
        observerMount.unmount();
      });
      expect(
        client.getQueryData<{ providers: Array<{ oauth_provider: string; models_synced_at: string | null }> }>([
          "ai-provider-auth",
        ])?.providers[0]?.models_synced_at,
      ).toBe(syncedA);

      // Let the older in-flight refetch settle with stale provB + unsynced provA: neither may regress or resurrect!
      await act(async () => {
        resolveRefetch({ data: { enabled: true, providers: [provA, provB] }, error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });
      const finalProviders = client.getQueryData<{
        providers: Array<{ oauth_provider: string; models_synced_at: string | null }>;
      }>(["ai-provider-auth"])?.providers;
      expect(finalProviders?.map((p) => p.oauth_provider)).toEqual(["openrouter"]);
      expect(finalProviders?.[0]?.models_synced_at).toBe(syncedA);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #675 round 5: disconnecting provider A does not cancel provider B's in-flight background watch poll", async () => {
    vi.useFakeTimers();
    try {
      const provA = {
        provider_code: "claude",
        oauth_provider: "anthropic",
        name: "Claude",
        active: true,
        status: "connected",
        account_label: "claude-user",
        expires_at: null,
        models: ["claude-sonnet-4"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "pkce_callback",
      };
      const provB = {
        provider_code: "openrouter",
        oauth_provider: "openrouter",
        name: "OpenRouter",
        active: true,
        status: "connected",
        account_label: "or-user",
        expires_at: null,
        models: [] as string[],
        models_synced_at: null as string | null,
        models_error: null,
        flow: "pkce_callback",
      };
      const syncedB = "2026-12-01T00:00:09.000Z";

      let resolvePollB!: (value: unknown) => void;
      invoke
        // 1. Cold-cache initial read sees both connected (provB unsynced)
        .mockResolvedValueOnce({ data: { enabled: true, providers: [provA, provB] }, error: null })
        // 2. Finish openrouter -> invalidates query and starts background watch for openrouter
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        // 3. Observer refetch triggered by finish invalidation (still unsynced provB)
        .mockResolvedValueOnce({ data: { enabled: true, providers: [provA, provB] }, error: null })
        // 4. First background poll for openrouter stays in-flight when anthropic disconnects
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollB = resolve; }))
        // 5. Disconnect anthropic
        .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null })
        // 6. Observer refetch after disconnect remains pending while poll B finishes
        .mockImplementationOnce(() => new Promise(() => {}));

      const { client, wrapper } = queryWrapper();
      const invalidateSpy = vi.spyOn(client, "invalidateQueries");
      renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      const { result: disconnectHook } = renderHook(() => useDisconnectAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "https://postora.cloud/cb?code=c&state=s" });
      });

      // Kick off openrouter's background watch poll so it is actively in-flight
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });

      // Disconnect anthropic while openrouter's background poll is still pending
      await act(async () => {
        await disconnectHook.current.mutateAsync("anthropic");
      });

      const healthInvalidationsBefore = invalidateSpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === "ai-provider-health",
      ).length;

      // Complete openrouter's in-flight background poll with syncedB while anthropic stays disconnected
      await act(async () => {
        resolvePollB({
          data: {
            enabled: true,
            providers: [provA, { ...provB, models: ["openai/gpt-4o"], models_synced_at: syncedB }],
          },
          error: null,
        });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const providers = client.getQueryData<{
        providers: Array<{ oauth_provider: string; status: string; models_synced_at: string | null }>;
      }>(["ai-provider-auth"])?.providers;
      expect(providers?.find((p) => p.oauth_provider === "anthropic")?.status).toBe("not_connected");
      expect(providers?.find((p) => p.oauth_provider === "openrouter")?.models_synced_at).toBe(syncedB);
      const healthInvalidationsAfter = invalidateSpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === "ai-provider-health",
      ).length;
      expect(healthInvalidationsAfter).toBe(healthInvalidationsBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #685: a cold-cache background read retries once under fresh epochs when an unrelated provider disconnects", async () => {
    vi.useFakeTimers();
    try {
      const provA = {
        provider_code: "claude",
        oauth_provider: "anthropic",
        name: "Claude",
        active: true,
        status: "connected",
        account_label: "claude-user",
        expires_at: null,
        models: ["claude-sonnet-4"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "pkce_callback",
      };
      const provB = {
        provider_code: "moonshot",
        oauth_provider: "kimi-coding",
        name: "Kimi Code",
        active: true,
        status: "connected",
        account_label: "kimi-user",
        expires_at: null,
        models: ["kimi-k2-thinking"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "device_code",
      };
      const syncedB = "2026-12-01T00:00:09.000Z";

      let resolvePollB!: (value: unknown) => void;
      invoke
        // 1. the finished login
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        // 2. provider B's first watch poll, still in flight
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollB = resolve; }))
        // 3. provider A's disconnect
        .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null })
        // 4. the bounded retry of the cold-cache read
        .mockResolvedValueOnce({
          data: { enabled: true, providers: [provA, { ...provB, models_synced_at: syncedB }] },
          error: null,
        });

      // No capabilities observer is mounted, so the cache stays COLD.
      const { client, wrapper } = queryWrapper();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      const { result: disconnectHook } = renderHook(() => useDisconnectAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });

      // Provider B's first watch poll starts and stays in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      // Provider A disconnects while B's poll is still running: A's epoch
      // change fences the cold-cache publication of B's snapshot.
      await act(async () => {
        await disconnectHook.current.mutateAsync("anthropic");
      });
      expect(client.getQueryData(["ai-provider-auth"])).toBeUndefined();

      // The poll resolves with B's synced snapshot.
      await act(async () => {
        resolvePollB({
          data: { enabled: true, providers: [provA, { ...provB, models_synced_at: syncedB }] },
          error: null,
        });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const cached = client.getQueryData<{
        providers: Array<{ oauth_provider: string; models_synced_at: string | null }>;
      }>(["ai-provider-auth"]);
      expect(
        cached?.providers.find((p) => p.oauth_provider === "kimi-coding")?.models_synced_at,
      ).toBe(syncedB);
      expect(invoke).toHaveBeenCalledTimes(4);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-config"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #685 round 29: a cold-cache retry never outlives the watch that asked for it", async () => {
    vi.useFakeTimers();
    try {
      const provB = {
        provider_code: "moonshot",
        oauth_provider: "kimi-coding",
        name: "Kimi Code",
        active: true,
        status: "connected",
        account_label: "kimi-user",
        expires_at: null,
        models: ["kimi-k2-thinking"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "device_code",
      };

      let resolvePollB!: (value: unknown) => void;
      invoke
        // 1. the finished login
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "kimi-user" }, error: null })
        // 2. provider B's first watch poll, still in flight
        .mockImplementationOnce(() => new Promise((resolve) => { resolvePollB = resolve; }))
        // 3. provider B's disconnect
        .mockResolvedValueOnce({ data: { status: "not_connected" }, error: null });

      // No capabilities observer is mounted, so the cache stays COLD.
      const { client, wrapper } = queryWrapper();
      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      const { result: disconnectHook } = renderHook(() => useDisconnectAiOAuth(), { wrapper });

      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "kimi-coding", pasted: "code#state" });
      });

      // Provider B's first watch poll starts and stays in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      // Provider B disconnects while its own poll is still running: the watch
      // is retired and B's auth epoch changes.
      await act(async () => {
        await disconnectHook.current.mutateAsync("kimi-coding");
      });

      // The poll resolves: the cold-cache publication is fenced, and no retry
      // may fire for a watch that no longer exists.
      await act(async () => {
        resolvePollB({ data: { enabled: true, providers: [provB] }, error: null });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(invoke).toHaveBeenCalledTimes(3);
      expect(client.getQueryData(["ai-provider-auth"])).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Issue #685: a completed watch never fences an observer read that started after it", async () => {
    vi.useFakeTimers();
    try {
      const provA = {
        provider_code: "openrouter",
        oauth_provider: "openrouter",
        name: "OpenRouter",
        active: true,
        status: "connected",
        account_label: "or-user",
        expires_at: null,
        models: ["openai/gpt-4o"],
        models_synced_at: "2026-12-01T00:00:00.000Z",
        models_error: null,
        flow: "pkce_callback",
      };
      const watchSyncedAt = "2026-12-01T00:00:08.000Z";
      const observerSyncedAt = "2026-12-01T00:00:09.000Z";

      let resolveWatchPoll!: (value: unknown) => void;
      let resolveObserverRead!: (value: unknown) => void;
      invoke
        // 1. the observer's initial read
        .mockResolvedValueOnce({ data: { enabled: false, providers: [provA] }, error: null })
        // 2. the finished login
        .mockResolvedValueOnce({ data: { status: "connected", account_label: "or-user" }, error: null })
        // 3. the observer refetch the login triggers
        .mockResolvedValueOnce({ data: { enabled: false, providers: [provA] }, error: null })
        // 4. the background watch poll, still in flight
        .mockImplementationOnce(() => new Promise((resolve) => { resolveWatchPoll = resolve; }))
        // 5. an observer read that starts AFTER the watch poll
        .mockImplementationOnce(() => new Promise((resolve) => { resolveObserverRead = resolve; }));

      const { client, wrapper } = queryWrapper();
      renderHook(() => useAiProviderAuthCapabilities(), { wrapper });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const { result: finishHook } = renderHook(() => useFinishAiOAuth(), { wrapper });
      await act(async () => {
        await finishHook.current.mutateAsync({ provider: "openrouter", pasted: "code#state" });
      });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(invoke).toHaveBeenCalledTimes(3);

      // The background watch poll starts and stays in flight.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_050);
      });
      expect(invoke).toHaveBeenCalledTimes(4);

      // A later observer read starts while the watch poll is still in flight.
      await act(async () => {
        void client.invalidateQueries({ queryKey: ["ai-provider-auth"] });
        await Promise.resolve();
      });
      expect(invoke).toHaveBeenCalledTimes(5);

      // The watch poll completes the watch (the sync advanced).
      await act(async () => {
        resolveWatchPoll({
          data: { enabled: false, providers: [{ ...provA, models_synced_at: watchSyncedAt }] },
          error: null,
        });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      // The observer's read resolves afterwards: retiring the watch is not an
      // auth transition, so it must not freeze this fresh snapshot.
      await act(async () => {
        resolveObserverRead({
          data: { enabled: true, providers: [{ ...provA, models_synced_at: observerSyncedAt }] },
          error: null,
        });
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1);
      });

      const cached = client.getQueryData<{
        enabled: boolean;
        providers: Array<{ oauth_provider: string; models_synced_at: string | null }>;
      }>(["ai-provider-auth"]);
      expect(cached?.enabled).toBe(true);
      expect(cached?.providers[0]?.models_synced_at).toBe(observerSyncedAt);
    } finally {
      vi.useRealTimers();
    }
  });
});
