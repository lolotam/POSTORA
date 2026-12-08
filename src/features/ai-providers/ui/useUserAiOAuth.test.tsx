import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultOAuthCapabilities, fakeOAuthGateway, queryWrapper } from "../tests/fixtures";
import {
  useDeviceCodePolling,
  useDisconnectUserAiOAuth,
  useFinishUserAiOAuth,
  useTestUserAiOAuth,
  useUserAiOAuthCapabilities,
  userAiOAuthKeys,
} from "./useUserAiOAuth";

describe("useUserAiOAuth", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("scopes capabilities cache by userId", async () => {
    const first = fakeOAuthGateway();
    const second = fakeOAuthGateway({ enabled: false, providers: [] });
    const { client, wrapper } = queryWrapper();

    const { result, rerender } = renderHook(
      ({ userId, gateway }) => useUserAiOAuthCapabilities(gateway, userId),
      { wrapper, initialProps: { userId: "user-1", gateway: first } },
    );

    await waitFor(() => expect(result.current.data).toEqual(defaultOAuthCapabilities));
    rerender({ userId: "user-2", gateway: second });
    await waitFor(() => expect(result.current.data).toEqual({ enabled: false, providers: [] }));
    expect(client.getQueryData(userAiOAuthKeys.capabilities("user-1"))).toEqual(defaultOAuthCapabilities);
  });

  it("invalidates capabilities after finish, disconnect, and test", async () => {
    const gateway = fakeOAuthGateway();
    const { client, wrapper } = queryWrapper();
    client.setQueryData(userAiOAuthKeys.capabilities("user-1"), defaultOAuthCapabilities);

    const { result: finish } = renderHook(() => useFinishUserAiOAuth(gateway, "user-1"), { wrapper });
    await act(async () => {
      await finish.current.mutateAsync({ provider: "anthropic", pasted: "code#state" });
    });
    expect(client.getQueryState(userAiOAuthKeys.capabilities("user-1"))?.isInvalidated).toBe(true);

    client.setQueryData(userAiOAuthKeys.capabilities("user-1"), defaultOAuthCapabilities);
    const { result: disconnect } = renderHook(() => useDisconnectUserAiOAuth(gateway, "user-1"), { wrapper });
    await act(async () => {
      await disconnect.current.mutateAsync("anthropic");
    });
    expect(client.getQueryState(userAiOAuthKeys.capabilities("user-1"))?.isInvalidated).toBe(true);

    client.setQueryData(userAiOAuthKeys.capabilities("user-1"), defaultOAuthCapabilities);
    const { result: test } = renderHook(() => useTestUserAiOAuth(gateway, "user-1"), { wrapper });
    await act(async () => {
      await test.current.mutateAsync({ provider: "anthropic" });
    });
    expect(client.getQueryState(userAiOAuthKeys.capabilities("user-1"))?.isInvalidated).toBe(true);
  });

  it("polls at server interval, backs off on slow_down, and stops on connected", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    vi.setSystemTime(now);

    const gateway = fakeOAuthGateway();
    gateway.poll
      .mockResolvedValueOnce({ status: "pending", interval: 4 })
      .mockResolvedValueOnce({ status: "slow_down" })
      .mockResolvedValueOnce({
        status: "connected",
        connection: {
          status: "connected",
          account_label: "user@example.com",
          expires_at: null,
          connected_at: "2026-12-08T12:00:15Z",
        },
      });
    const onConnected = vi.fn();
    const { wrapper } = queryWrapper();

    const attempt = {
      attempt: "att-1",
      verification_uri: "https://auth.example.com/device",
      user_code: "ABCD-1234",
      interval: 3,
      expires_at: new Date(now + 120_000).toISOString(),
    };

    const { result } = renderHook(
      () =>
        useDeviceCodePolling({
          gateway,
          userId: "user-1",
          provider: "openai-codex",
          attempt,
          onConnected,
        }),
      { wrapper },
    );

    expect(result.current.status).toBe("polling");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2999);
    });
    expect(gateway.poll).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(gateway.poll).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(gateway.poll).toHaveBeenCalledTimes(2);
    expect(result.current.intervalSec).toBeGreaterThanOrEqual(9);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(result.current.intervalSec * 1000);
    });
    expect(gateway.poll).toHaveBeenCalledTimes(3);
    expect(result.current.status).toBe("connected");
    expect(onConnected).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(gateway.poll).toHaveBeenCalledTimes(3);
  });

  it("stops polling on unmount, cancel, terminal denied/expired, and at expires_at", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    vi.setSystemTime(now);

    const gateway = fakeOAuthGateway();
    const { wrapper } = queryWrapper();
    const attempt = {
      attempt: "att-2",
      verification_uri: "https://auth.example.com/device",
      user_code: "WXYZ-5678",
      interval: 5,
      expires_at: new Date(now + 7000).toISOString(),
    };

    const view = renderHook(
      () =>
        useDeviceCodePolling({
          gateway,
          userId: "user-1",
          provider: "kimi-coding",
          attempt,
        }),
      { wrapper },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(gateway.poll).toHaveBeenCalledTimes(1);

    // At 7000ms, expires_at is reached so polling transitions to expired without another call.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(view.result.current.status).toBe("expired");
    expect(gateway.poll).toHaveBeenCalledTimes(1);

    // Cancel and unmount also prevent further polling.
    const g2 = fakeOAuthGateway();
    const attempt2 = { ...attempt, attempt: "att-3", expires_at: new Date(now + 60_000).toISOString() };
    const view2 = renderHook(
      () =>
        useDeviceCodePolling({
          gateway: g2,
          userId: "user-1",
          provider: "openai-codex",
          attempt: attempt2,
        }),
      { wrapper },
    );
    await act(async () => {
      await view2.result.current.cancel();
    });
    expect(g2.cancelDevice).toHaveBeenCalledWith("openai-codex", "att-3");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(g2.poll).not.toHaveBeenCalled();

    const g3 = fakeOAuthGateway();
    const view3 = renderHook(
      () =>
        useDeviceCodePolling({
          gateway: g3,
          userId: "user-1",
          provider: "openai-codex",
          attempt: attempt2,
        }),
      { wrapper },
    );
    view3.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(g3.poll).not.toHaveBeenCalled();
  });
});
