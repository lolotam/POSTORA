import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { supabase } from "@/integrations/supabase/client";
import { DELETE_BLOCKED_BY_RECORDS, useDeleteDisconnectedWhatsApp } from "@/hooks/useDeleteDisconnectedWhatsApp";

const auth = vi.hoisted(() => ({ user: { id: "test-user-id" } as { id: string } | null }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: auth.user }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn(),
  },
}));

let queryClient: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client: queryClient }, children);
}

function deleteChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, Mock> = {};
  chain.delete = vi.fn().mockReturnValue(chain);
  chain.eq = vi.fn().mockReturnValue(chain);
  chain.select = vi.fn().mockResolvedValue(result);
  (supabase.from as Mock).mockReturnValue(chain);
  return chain;
}

describe("useDeleteDisconnectedWhatsApp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: "test-user-id" };
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  });

  it("deletes only an inactive WhatsApp row of the signed-in owner", async () => {
    const chain = deleteChain({ data: [{ id: "acc-1" }], error: null });

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("acc-1");
    });

    expect(supabase.from).toHaveBeenCalledWith("social_accounts");
    expect(chain.delete).toHaveBeenCalledTimes(1);
    expect(chain.eq).toHaveBeenCalledWith("id", "acc-1");
    expect(chain.eq).toHaveBeenCalledWith("user_id", "test-user-id");
    expect(chain.eq).toHaveBeenCalledWith("platform", "whatsapp");
    expect(chain.eq).toHaveBeenCalledWith("is_active", false);
  });

  it("treats a delete that matched no row as a failure, not a success", async () => {
    deleteChain({ data: [], error: null });

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-gone")).rejects.toThrow("not_deleted");
    });
  });

  it("reports a retained-records block apart from a transient failure", async () => {
    deleteChain({ data: null, error: { code: "23503", message: "violates foreign key constraint partner_dispatch_intents_account_in_workspace" } });

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-partner")).rejects.toThrow(DELETE_BLOCKED_BY_RECORDS);
    });
  });

  it("surfaces a database error", async () => {
    deleteChain({ data: null, error: new Error("permission denied") });

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-1")).rejects.toThrow("permission denied");
    });
  });

  it("does not touch the database when nobody is signed in", async () => {
    auth.user = null;

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync("acc-1")).rejects.toThrow("not_signed_in");
    });

    expect(supabase.from).not.toHaveBeenCalled();
  });

  it.each([
    ["success", { data: [{ id: "acc-1" }], error: null }],
    ["failure", { data: [], error: null }],
  ])("refreshes both disconnected lists after a %s", async (_label, outcome) => {
    deleteChain(outcome);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useDeleteDisconnectedWhatsApp(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("acc-1").catch(() => undefined);
    });

    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["whatsapp-reconnectable"] });
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["whatsapp-reconnectable-qr"] });
    });
  });
});
