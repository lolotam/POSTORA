import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useWhatsAppConnect, useWhatsAppDisconnect, useWhatsAppReconnect } from "../useWhatsAppConnect";

const mocks = vi.hoisted(() => ({ signup: vi.fn(), invoke: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/whatsappEmbeddedSignup", () => ({ launchWhatsAppSignup: mocks.signup }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { functions: { invoke: mocks.invoke } } }));
vi.mock("@/hooks/use-toast", () => ({ toast: mocks.toast }));

// The hook reads its refusal copy through the translator, so the mock hands out the
// English default the call site ships.
const translate = vi.hoisted(() => (key: string, fallback?: string) => fallback ?? key);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

/** A refused edge call: supabase-js keeps the body in the error's Response. */
function refusal(status: number, body: unknown) {
  return Object.assign(new Error("Edge Function returned a non-2xx status code"), {
    context: new Response(JSON.stringify(body), { status }),
  });
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A reconnect list whose *first* fetch is still pending, which is the case `invalidateQueries`
 * alone cannot fix (Issue #614, thread mudP): with no data yet, `Query.fetch` hands the
 * invalidation's refetch the same in-flight retryer, so the pre-mutation result lands
 * afterwards and undoes the change.
 */
function inFlightReconnectList(
  queryKey: string[],
  freshResult: Array<{ id: string }> = [],
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const staleFirstFetch = makeDeferred<Array<{ id: string }>>();
  const queryFn = vi
    .fn()
    .mockImplementationOnce(() => staleFirstFetch.promise)
    .mockImplementation(() => Promise.resolve(freshResult));
  const observer = new QueryObserver(client, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  expect(queryFn).toHaveBeenCalledTimes(1);
  return { client, queryKey, staleFirstFetch, queryFn, unsubscribe };
}

beforeEach(() => { vi.clearAllMocks(); });

it("successful signup invalidates the reconnect banner immediately", async () => {
  const client = new QueryClient();
  client.setQueryData(["accounts-needing-reauth", "user-1"], ["old"]);
  mocks.signup.mockResolvedValue({ code: "test-code" });
  mocks.invoke.mockResolvedValue({ data: {}, error: null });
  const { result } = renderHook(() => useWhatsAppConnect(), { wrapper: wrapperFor(client) });
  await act(() => result.current.mutateAsync("cloud_api"));
  expect(client.getQueryState(["accounts-needing-reauth", "user-1"])?.isInvalidated).toBe(true);
});

it("a partial remote disconnect tells the owner how to finish logout", async () => {
  mocks.invoke.mockResolvedValue({ data: { success: true, teardown: { deactivated: true, evolution: "failed" } }, error: null });
  const { result } = renderHook(() => useWhatsAppDisconnect(), { wrapper: wrapperFor(new QueryClient()) });
  await act(() => result.current.mutateAsync("acc-1"));
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: "WhatsApp disconnected locally",
    description: expect.stringContaining("Remove the linked device"),
  }));
});

it("a successful Meta reconnect refreshes Previously connected, so the row stops offering a delete", async () => {
  const client = new QueryClient();
  const listKey = ["whatsapp-reconnectable", "user-1"];
  client.setQueryData(listKey, [{ id: "acc-1" }]);
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
  const { result } = renderHook(() => useWhatsAppReconnect(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("acc-1"));

  expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
});

it("a disconnect refreshes both Previously connected lists under the app's 5-minute staleTime", async () => {
  // Both reconnectable queries cache their initial empty result as fresh for 5 minutes, so
  // without an explicit invalidation the disconnected number stays missing from the list.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 5 * 60 * 1000, retry: false } },
  });
  const metaKey = ["whatsapp-reconnectable", "user-1"];
  const qrKey = ["whatsapp-reconnectable-qr", "user-1"];
  client.setQueryData(metaKey, []);
  client.setQueryData(qrKey, []);
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
  const { result } = renderHook(() => useWhatsAppDisconnect(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("acc-1"));

  expect(client.getQueryState(metaKey)?.isInvalidated).toBe(true);
  expect(client.getQueryState(qrKey)?.isInvalidated).toBe(true);
});

it("a connect clears the reactivated row out of Previously connected under the 5-minute staleTime", async () => {
  // exchange_signup reactivates the row the disconnect just moved into the reconnect list,
  // so that list has to refetch or it keeps offering a delete that can only fail.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 5 * 60 * 1000, retry: false } },
  });
  const metaKey = ["whatsapp-reconnectable", "user-1"];
  client.setQueryData(metaKey, [{ id: "acc-1" }]);
  mocks.signup.mockResolvedValue({ code: "test-code" });
  mocks.invoke.mockResolvedValue({ data: {}, error: null });
  const { result } = renderHook(() => useWhatsAppConnect(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("coexistence"));

  expect(client.getQueryState(metaKey)?.isInvalidated).toBe(true);
});

it.each([
  ["disconnect", useWhatsAppDisconnect],
  ["reconnect", useWhatsAppReconnect],
] as const)("successful %s invalidates the reconnect banner immediately", async (_action, useMutation) => {
  const client = new QueryClient();
  const bannerKey = ["accounts-needing-reauth", "user-1"];
  client.setQueryData(bannerKey, ["flagged-account"]);
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
  const { result } = renderHook(() => useMutation(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("acc-1"));

  expect(client.getQueryState(bannerKey)?.isInvalidated).toBe(true);
});

it.each([
  [
    "account_operation_in_progress",
    "This number is busy with another action right now. Wait a minute and try again.",
  ],
  [
    "workspace_missing",
    "This WhatsApp number has no workspace, so it cannot be reconnected. Contact support to restore it.",
  ],
])("a Meta reconnect refused with %s says what to do", async (code, description) => {
  // Another change to this number is still running, or the account has no workspace. Both
  // are cases the owner can act on, so the toast says which one it is.
  mocks.invoke.mockResolvedValue({
    data: null,
    error: refusal(409, { error: "refused", code }),
  });
  const { result } = renderHook(() => useWhatsAppReconnect(), { wrapper: wrapperFor(new QueryClient()) });

  await act(async () => {
    await result.current.mutateAsync("acc-1").catch(() => undefined);
  });

  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Reconnect failed", description }),
  );
});

it("a connection refused because the number is already connected in Direct QR says to remove that connection", async () => {
  mocks.signup.mockResolvedValue({ code: "test-code" });
  mocks.invoke.mockResolvedValue({
    data: null,
    error: refusal(409, {
      error: "This WhatsApp number is connected in Direct QR mode",
      code: "direct_qr_connection_conflict",
    }),
  });
  const { result } = renderHook(() => useWhatsAppConnect(), { wrapper: wrapperFor(new QueryClient()) });

  await act(async () => {
    await result.current.mutateAsync("cloud_api").catch(() => undefined);
  });

  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "WhatsApp connection failed",
      description:
        "This number is already connected in Direct QR mode. Remove that connection first, then connect it again.",
    }),
  );
});

it("a signup cancels a reconnect list's in-flight first fetch so its stale result cannot undo the invalidation", async () => {
  // The list is still on its first fetch when the signup reactivates the row. Without a cancel
  // the invalidation's refetch reuses that fetch and the number stays in "Previously connected",
  // still offering a permanent delete that can only fail on a now-active account.
  const { client, queryKey, staleFirstFetch, queryFn, unsubscribe } = inFlightReconnectList([
    "whatsapp-reconnectable",
    "user-1",
  ]);
  mocks.signup.mockResolvedValue({ code: "test-code" });
  mocks.invoke.mockResolvedValue({ data: {}, error: null });
  const { result } = renderHook(() => useWhatsAppConnect(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("coexistence"));

  // A genuine refetch ran instead of the pending first fetch being reused.
  expect(queryFn).toHaveBeenCalledTimes(2);
  await waitFor(() => {
    expect(client.getQueryData(queryKey)).toEqual([]);
  });

  // The cancelled first fetch answers late and must not overwrite the refreshed list.
  await act(async () => {
    staleFirstFetch.resolve([{ id: "acc-1" }]);
    await staleFirstFetch.promise;
  });
  expect(client.getQueryData(queryKey)).toEqual([]);

  unsubscribe();
});

it("a disconnect cancels the QR reconnect list's in-flight first fetch so the number is not lost", async () => {
  // The Direct QR list caches its empty first result for the app-wide 5-minute staleTime, so a
  // stale in-flight fetch landing after the disconnect would keep the number out of the list.
  const { client, queryKey, staleFirstFetch, queryFn, unsubscribe } = inFlightReconnectList(
    ["whatsapp-reconnectable-qr", "user-1"],
    [{ id: "acc-1" }],
  );
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });
  const { result } = renderHook(() => useWhatsAppDisconnect(), { wrapper: wrapperFor(client) });

  await act(() => result.current.mutateAsync("acc-1"));

  expect(queryFn).toHaveBeenCalledTimes(2);
  await waitFor(() => {
    expect(client.getQueryData(queryKey)).toEqual([{ id: "acc-1" }]);
  });

  await act(async () => {
    staleFirstFetch.resolve([]);
    await staleFirstFetch.promise;
  });
  expect(client.getQueryData(queryKey)).toEqual([{ id: "acc-1" }]);

  unsubscribe();
});

it("a disconnect invokes onAccountEvicted right after evicting the account from social_accounts and before refetching", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } },
  });
  const socialKey = ["social_accounts", "user-1"];
  client.setQueryData(socialKey, [{ id: "acc-1" }, { id: "acc-2" }]);
  const events: string[] = [];
  const queryFn = vi.fn().mockImplementation(async () => {
    events.push("refetch");
    return [{ id: "acc-2" }];
  });
  const observer = new QueryObserver(client, { queryKey: socialKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });

  const { result } = renderHook(
    () =>
      useWhatsAppDisconnect({
        onBeforeRefresh: (id) => {
          events.push(`beforeRefresh:${id}`);
          expect(client.getQueryData(socialKey)).toEqual([{ id: "acc-1" }, { id: "acc-2" }]);
        },
        onAccountEvicted: (id) => {
          events.push(`evicted:${id}`);
          expect(client.getQueryData(socialKey)).toEqual([{ id: "acc-2" }]);
          expect(client.getQueryState(socialKey)?.isInvalidated).toBe(false);
        },
      }),
    { wrapper: wrapperFor(client) },
  );

  await act(() => result.current.mutateAsync("acc-1"));

  expect(events.slice(0, 3)).toEqual([
    "beforeRefresh:acc-1",
    "evicted:acc-1",
    "refetch",
  ]);
  unsubscribe();
});

it("a reconnect invokes onReconnected synchronously on success before refetch completes", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } },
  });
  const socialKey = ["social_accounts", "user-1"];
  client.setQueryData(socialKey, []);
  const pendingRefetch = makeDeferred<Array<{ id: string }>>();
  const observer = new QueryObserver(client, {
    queryKey: socialKey,
    queryFn: () => pendingRefetch.promise,
  });
  const unsubscribe = observer.subscribe(() => {});
  const onReconnected = vi.fn();
  mocks.invoke.mockResolvedValue({ data: { success: true }, error: null });

  const { result } = renderHook(
    () => useWhatsAppReconnect({ onReconnected }),
    { wrapper: wrapperFor(client) },
  );

  await act(() => result.current.mutateAsync("acc-1"));

  expect(onReconnected).toHaveBeenCalledTimes(1);
  expect(onReconnected).toHaveBeenCalledWith("acc-1");
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "WhatsApp reconnected" }));
  expect(client.getQueryState(socialKey)?.fetchStatus).toBe("fetching");

  await act(async () => {
    pendingRefetch.resolve([{ id: "acc-1" }]);
    await pendingRefetch.promise;
  });
  unsubscribe();
});
