import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { useHistoryAccounts } from "@/hooks/history/useHistoryAccounts";

const authState = vi.hoisted(() => ({ userId: "user-1" as string | undefined }));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: authState.userId ? { id: authState.userId } : null }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

interface FakeBuilder {
  selectArg: string | undefined;
  eqCalls: Array<[string, unknown]>;
  inCalls: Array<[string, unknown]>;
  then: (resolve: (value: unknown) => void, reject?: (error: unknown) => void) => Promise<unknown>;
}

// Thenable stand-in for the Supabase builder the hook awaits. Each builder
// records the select/eq/in filters it received and resolves with the next
// queued result, so every network call is observable and countable.
function makeBuilder(
  results: Array<{ data: unknown; error: unknown }>,
  builders: FakeBuilder[],
): FakeBuilder {
  const builder: FakeBuilder = {
    selectArg: undefined,
    eqCalls: [],
    inCalls: [],
    then: (resolve, reject) => {
      const result = results.shift() ?? { data: [], error: null };
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  const recordAndReturn = (calls: Array<[string, unknown]>) =>
    (column: string, value: unknown) => {
      calls.push([column, value]);
      return builder;
    };
  (builder as unknown as { select: Mock }).select = vi.fn((arg: string) => {
    builder.selectArg = arg;
    return builder;
  });
  (builder as unknown as { eq: Mock }).eq = vi.fn(recordAndReturn(builder.eqCalls));
  (builder as unknown as { in: Mock }).in = vi.fn(recordAndReturn(builder.inCalls));
  builders.push(builder);
  return builder;
}

function createWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const HISTORY_IDS = ["acct-b", "acct-a", "acct-b", "", null, undefined] as Array<
  string | null | undefined
>;

describe("useHistoryAccounts (History account cache regression)", () => {
  let client: QueryClient;
  let builders: FakeBuilder[];
  let results: Array<{ data: unknown; error: unknown }>;

  beforeEach(() => {
    authState.userId = "user-1";
    builders = [];
    results = [];
    (supabase.from as Mock).mockImplementation(() => makeBuilder(results, builders));
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    client.clear();
    vi.clearAllMocks();
  });

  it("maps rows into the display cache: profile names, TikTok handles, inactive accounts preserved", async () => {
    results = [
      {
        data: [
          {
            id: "acct-a",
            platform: "instagram",
            platform_username: "insta.one",
            avatar_url: "https://cdn/a.jpg",
            account_metadata: null,
            social_profile_id: "prof-1",
            social_profiles: { name: "Main Profile" },
          },
          {
            id: "acct-b",
            platform: "tiktok",
            platform_username: "fallback.handle",
            avatar_url: null,
            account_metadata: { tiktok_username: "real.handle" },
            social_profile_id: "prof-1",
            social_profiles: { name: "Main Profile" },
          },
          {
            id: "acct-c",
            platform: "tiktok",
            platform_username: "platform.handle",
            avatar_url: null,
            account_metadata: { creator_username: "creator.handle" },
            social_profile_id: null,
            social_profiles: null,
          },
          {
            // Disconnected long ago but still referenced by old posts.
            id: "acct-d",
            platform: "facebook",
            platform_username: "old.page",
            avatar_url: null,
            account_metadata: null,
            social_profile_id: null,
            social_profiles: null,
          },
        ],
        error: null,
      },
    ];

    const { result } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({
      "acct-a": {
        username: "insta.one",
        avatarUrl: "https://cdn/a.jpg",
        profileName: "Main Profile",
        tiktokUsername: null,
      },
      "acct-b": {
        username: "fallback.handle",
        avatarUrl: null,
        profileName: "Main Profile",
        tiktokUsername: "real.handle",
      },
      "acct-c": {
        username: "platform.handle",
        avatarUrl: null,
        profileName: null,
        tiktokUsername: "creator.handle",
      },
      "acct-d": {
        username: "old.page",
        avatarUrl: null,
        profileName: null,
        tiktokUsername: null,
      },
    });
  });

  it("queries by canonical sorted distinct ids with an explicit user filter and no is_active filter", async () => {
    results = [{ data: [], error: null }];

    const { result } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(supabase.from).toHaveBeenCalledWith("social_accounts");
    expect(builders).toHaveLength(1);
    expect(builders[0].inCalls).toContainEqual(["id", ["acct-a", "acct-b"]]);
    expect(builders[0].eqCalls).toContainEqual(["user_id", "user-1"]);
    const eqColumns = builders[0].eqCalls.map(([column]) => column);
    expect(eqColumns).not.toContain("is_active");
    expect(builders[0].selectArg).toContain("social_profiles!social_accounts_social_profile_id_fkey");
  });

  it("serves twenty fresh identical mounts from one fetch on the same client", async () => {
    results = [
      {
        data: [
          {
            id: "acct-a",
            platform: "instagram",
            platform_username: "insta.one",
            avatar_url: null,
            account_metadata: null,
            social_profile_id: "prof-1",
            social_profiles: { name: "Main Profile" },
          },
        ],
        error: null,
      },
    ];

    let lastData: unknown;
    for (let mount = 0; mount < 20; mount++) {
      const { result, unmount } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
        wrapper: createWrapper(client),
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      lastData = result.current.data;
      unmount();
    }

    // The old page-level useState cache refetched on every remount; the query
    // cache must keep this to exactly one network call.
    expect(builders).toHaveLength(1);
    expect(lastData).toEqual({
      "acct-a": {
        username: "insta.one",
        avatarUrl: null,
        profileName: "Main Profile",
        tiktokUsername: null,
      },
    });
  });

  it("refetches when the existing social_accounts realtime prefix is invalidated", async () => {
    results = [
      {
        data: [
          {
            id: "acct-a",
            platform: "instagram",
            platform_username: "before",
            avatar_url: null,
            account_metadata: null,
            social_profile_id: null,
            social_profiles: null,
          },
        ],
        error: null,
      },
      {
        data: [
          {
            id: "acct-a",
            platform: "instagram",
            platform_username: "after",
            avatar_url: null,
            account_metadata: null,
            social_profile_id: null,
            social_profiles: null,
          },
        ],
        error: null,
      },
    ];

    const { result } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });
    await waitFor(() => expect(result.current.data?.["acct-a"]?.username).toBe("before"));

    await act(async () => {
      await client.invalidateQueries({ queryKey: ["social_accounts"] });
    });

    expect(builders).toHaveLength(2);
    await waitFor(() => expect(result.current.data?.["acct-a"]?.username).toBe("after"));
  });

  it("never serves the previous user's data after the user changes", async () => {
    const userOneRow = {
      id: "acct-a",
      platform: "instagram",
      platform_username: "user-one-account",
      avatar_url: null,
      account_metadata: null,
      social_profile_id: null,
      social_profiles: null,
    };
    const userTwoRow = {
      id: "acct-a",
      platform: "instagram",
      platform_username: "user-two-account",
      avatar_url: null,
      account_metadata: null,
      social_profile_id: null,
      social_profiles: null,
    };
    results = [
      { data: [userOneRow], error: null },
      { data: [userTwoRow], error: null },
    ];

    const { result, rerender } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });
    await waitFor(() => expect(result.current.data?.["acct-a"]?.username).toBe("user-one-account"));
    expect(builders[0].eqCalls).toContainEqual(["user_id", "user-1"]);

    authState.userId = "user-2";
    rerender();

    await waitFor(() =>
      expect(result.current.data?.["acct-a"]?.username).toBe("user-two-account"),
    );
    expect(builders).toHaveLength(2);
    expect(builders[1].eqCalls).toContainEqual(["user_id", "user-2"]);
    // Distinct cache entries: user 2's fetch landed under its own key and
    // user 1's entry was never reused to answer it.
    expect(client.getQueryData(["social_accounts", "user-1", "history_display", "acct-a,acct-b"])).toEqual({
      "acct-a": expect.objectContaining({ username: "user-one-account" }),
    });
    expect(client.getQueryData(["social_accounts", "user-2", "history_display", "acct-a,acct-b"])).toEqual({
      "acct-a": expect.objectContaining({ username: "user-two-account" }),
    });
  });

  it("does not fetch when ids are empty or the user is unauthenticated", async () => {
    const empty = renderHook(() => useHistoryAccounts([]), { wrapper: createWrapper(client) });
    expect(supabase.from).not.toHaveBeenCalled();
    empty.unmount();

    authState.userId = undefined;
    renderHook(() => useHistoryAccounts(HISTORY_IDS), { wrapper: createWrapper(client) });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it("a manual refetch on a disabled query still makes no network request", async () => {
    // The History page retries a failed accounts fetch with refetch(), and
    // refetch bypasses `enabled`, so the queryFn itself must refuse the
    // empty-id and unauthenticated states instead of issuing a request with
    // an empty `in("id", [])` filter.
    const empty = renderHook(() => useHistoryAccounts([]), { wrapper: createWrapper(client) });
    await act(async () => {
      await empty.result.current.refetch();
    });
    expect(supabase.from).not.toHaveBeenCalled();
    empty.unmount();

    authState.userId = undefined;
    const anonymous = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });
    await act(async () => {
      await anonymous.result.current.refetch();
    });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it("keeps failures as errors instead of an empty cache", async () => {
    results = [{ data: null, error: { message: "boom", code: "XX000" } }];

    const { result } = renderHook(() => useHistoryAccounts(HISTORY_IDS), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error)?.message).toBe("boom");
    expect(result.current.data).toBeUndefined();
  });
});
